# The bash variant's sandbox image (agent-bench --sandbox docker).
#
# Ubuntu 24.04 because the workflow builds atomic-cli on an ubuntu-24.04
# runner and mounts that binary in: it links against glibc, and the image's
# glibc (2.39) must be at least as new as the one it was built with. The
# harness checks this when a task starts (`atomic-cli --help` in the
# container) and fails loudly if it does not run. Pinned by digest so a run
# is reproducible; bump the digest with the runner image.
#
# What a model's shell gets: bash, coreutils, grep, sed, awk (mawk), find,
# xargs, diff, perl (perl-base) and jq, plus ca-certificates (atomic-cli
# builds its HTTP client with the system roots and fails without any).
# No curl, wget, python or package
# manager use at run time (the container runs as a non-root user with a
# read-only root file system).
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

RUN apt-get update \
 && apt-get install --yes --no-install-recommends jq ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --user-group --create-home --home-dir /home/bench --shell /bin/bash bench \
 && mkdir -p /opt/atomic/bin /work

USER 10001:10001
WORKDIR /work
CMD ["sleep", "infinity"]
