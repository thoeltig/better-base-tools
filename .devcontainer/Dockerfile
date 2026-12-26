FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4

# The project-intel tests create their own repositories
RUN apt-get update \
  && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*

# The build has network but runs no package code; the container runs package code but has no network.
# --ignore-scripts is passed explicitly because the container can write to the plugins' .npmrc.
# Installed as root so package code cannot modify the dependencies.
WORKDIR /workspace
COPY package.json package-lock.json .npmrc ./
COPY plugins/batch_file_tools/scripts/package.json plugins/batch_file_tools/scripts/package-lock.json plugins/batch_file_tools/scripts/.npmrc plugins/batch_file_tools/scripts/
COPY plugins/project-intel-tool/scripts/package.json plugins/project-intel-tool/scripts/package-lock.json plugins/project-intel-tool/scripts/.npmrc plugins/project-intel-tool/scripts/
RUN for dir in . plugins/batch_file_tools/scripts plugins/project-intel-tool/scripts; do \
    (cd "$dir" && npm ci --ignore-scripts --no-audit --no-fund) || exit 1; \
  done \
  && npm cache clean --force

USER node
