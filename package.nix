{
  buildGoModule,
  gitMinimal,
  installShellFiles,
  lib,
  makeBinaryWrapper,
  stdenv,
  # The flake passes its commit and when it was made.
  rev ? null,
  lastModified ? null,
}:

buildGoModule (finalAttrs: {
  pname = "agx";
  # Until the first tag. The commit's time orders builds, so that a command replaces the daemon
  # an earlier generation left running; the commit alone would tell them apart without an order.
  version =
    "0.0.0-dev"
    + lib.optionalString (lastModified != null) ".${lastModified}"
    + lib.optionalString (rev != null) "+${rev}";

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./go.mod
      ./go.sum
      ./cmd
      ./gen/agx
      ./internal
    ];
  };

  vendorHash = "sha256-Q8VwW/Ih+EuUhOM16D357oMykKzLpwkvh4oywhq0Db0=";

  subPackages = [
    "cmd/agx"
    "cmd/agxd"
  ];

  nativeBuildInputs = [
    installShellFiles
    makeBinaryWrapper
  ];

  # agxd runs git itself, for packages and launch context, and may be started from an environment
  # without it, such as Home Manager activation. Appended, so the user's own git still comes first.
  postInstall = ''
    wrapProgram "$out/bin/agxd" --inherit-argv0 --suffix PATH : ${lib.makeBinPath [ gitMinimal ]}
  ''
  # Completions come from the built binary, so they need one that runs here.
  + lib.optionalString (stdenv.buildPlatform.canExecute stdenv.hostPlatform) ''
    installShellCompletion --cmd agx \
      --bash <("$out/bin/agx" completion bash) \
      --fish <("$out/bin/agx" completion fish) \
      --zsh <("$out/bin/agx" completion zsh)
  '';

  ldflags = [
    "-s"
    "-w"
    "-X github.com/tarik02-org/agx/internal/control.Version=${finalAttrs.version}"
  ];

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/agx" --version >/dev/null
    "$out/bin/agxd" --version >/dev/null
    runHook postInstallCheck
  '';

  meta = {
    description = "Directory-scoped skills, MCP servers, and instructions for coding agents";
    license = lib.licenses.mit;
    mainProgram = "agx";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
})
