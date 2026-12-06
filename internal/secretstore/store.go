package secretstore

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"sync"

	"github.com/gofrs/flock"
	"github.com/zalando/go-keyring"

	"github.com/tarik02-org/agx/internal/auth"
	"github.com/tarik02-org/agx/internal/storage"
	"github.com/tarik02-org/agx/internal/storage/statedb"
)

// masterKeyItem names the OS keychain item holding the secret store's key.
const masterKeyItem = "master-key"

// Store keeps encrypted secrets under a master key held by the OS keychain, which it asks only
// once a secret is used.
type Store struct {
	db *sql.DB
	// dir is the state directory, which holds the credential locks shared with other processes.
	dir string
	// mu guards key; concurrent first uses ask the keychain once.
	mu  sync.Mutex
	key []byte
}

// New keeps secrets in db, the state database in dir.
func New(db *sql.DB, dir string) *Store { return &Store{db: db, dir: dir} }

func (s *Store) Get(k string) (string, error) {
	var value string
	err := s.transaction(true, func(tx *sql.Tx) error {
		sealed, err := statedb.New(tx).GetSecret(context.Background(), k)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return auth.ErrNotStored
			}
			return err
		}
		key, err := s.masterKey(tx)
		if err != nil {
			return err
		}
		value, err = Unseal(key, k, sealed)
		return err
	})
	return value, err
}

func (s *Store) Set(k, value string) error {
	return s.transaction(false, func(tx *sql.Tx) error {
		key, err := s.masterKey(tx)
		if err != nil {
			return err
		}
		sealed, err := Seal(key, k, value)
		if err != nil {
			return err
		}
		err = statedb.New(tx).PutSecret(context.Background(), statedb.PutSecretParams{Key: k, Ciphertext: sealed})
		return err
	})
}

func (s *Store) Delete(k string) error {
	return s.transaction(false, func(tx *sql.Tx) error {
		return statedb.New(tx).DeleteSecret(context.Background(), k)
	})
}

// Lock keeps other processes sharing the store off the credential under k, such as the daemons
// of other configurations, until the returned function runs.
func (s *Store) Lock(k string) (func(), error) {
	name := sha256.Sum256([]byte(k))
	lock := flock.New(filepath.Join(s.dir, "credential-"+hex.EncodeToString(name[:8])+".lock"))
	if err := lock.Lock(); err != nil {
		return nil, err
	}
	return func() { _ = lock.Unlock() }, nil
}

// Reset removes credentials without touching configuration or other durable state.
func (s *Store) Reset() error {
	return s.transaction(false, func(tx *sql.Tx) error {
		err := statedb.New(tx).ResetSecrets(context.Background())
		if err == nil {
			s.mu.Lock()
			s.key = nil
			s.mu.Unlock()
		}
		return err
	})
}

// transaction runs op in a transaction; a read-only one waits for no writer.
func (s *Store) transaction(readOnly bool, op func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: readOnly})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := op(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// masterKey returns the store's key, asking the keychain only the first time, and creates it for
// a store that holds nothing yet.
func (s *Store) masterKey(tx *sql.Tx) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.key != nil {
		return s.key, nil
	}
	populated, err := statedb.New(tx).HasSecrets(context.Background())
	if err != nil {
		return nil, err
	}
	encoded, err := keychainGet(masterKeyItem)
	switch {
	case err == nil:
		key, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil || len(key) != 32 {
			return nil, errors.New("the secret store's master key in the OS keychain is damaged")
		}
		s.key = key
		return key, nil
	case !errors.Is(err, keyring.ErrNotFound):
		return nil, err
	case populated:
		return nil, fmt.Errorf(
			"the OS keychain has no master key for %s, so its secrets cannot be read; remove the stored credentials with agx secret logout --all, then store or log in again",
			storage.State(s.dir),
		)
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := keychainSet(masterKeyItem, base64.StdEncoding.EncodeToString(key)); err != nil {
		return nil, err
	}
	s.key = key
	return key, nil
}

// Seal encrypts a value with its storage key as authenticated context.
func Seal(key []byte, k, value string) (string, error) {
	aead, err := gcm(key)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(aead.Seal(nonce, nonce, []byte(value), []byte(k))), nil
}

// Unseal decrypts a value, checking its storage key as authenticated context.
func Unseal(key []byte, k, sealed string) (string, error) {
	aead, err := gcm(key)
	if err != nil {
		return "", err
	}
	b, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(b) < aead.NonceSize() {
		return "", errors.New("a secret store entry is damaged")
	}
	value, err := aead.Open(nil, b[:aead.NonceSize()], b[aead.NonceSize():], []byte(k))
	if err != nil {
		return "", errors.New("a secret store entry does not decrypt with the master key")
	}
	return string(value), nil
}

func gcm(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
