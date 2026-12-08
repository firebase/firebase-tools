FROM us-docker.pkg.dev/artifact-foundry-prod/docker-3p-trusted/node:24.22.2-trixie-slim AS app-env

ARG FIREBASE_TOOLS_VERSION=""
ARG FIREBASE_TOOLS_TARBALL=""

# Upgrade global npm from Airlock only if npm-3p-trusted has a newer stable
# semver than the version bundled with the base image (avoiding stale
# dist-tags.latest downgrades).
RUN --mount=type=secret,id=airlock_token \
    set -e && \
    AIRLOCK_TOKEN="$(cat /run/secrets/airlock_token)" && \
    trap 'rm -rf /tmp/.npmrc /tmp/npm-cache' EXIT && \
    (umask 077 && printf "registry=https://us-npm.pkg.dev/artifact-foundry-prod/npm-3p-trusted/\n//us-npm.pkg.dev/artifact-foundry-prod/npm-3p-trusted/:always-auth=true\n//us-npm.pkg.dev/artifact-foundry-prod/npm-3p-trusted/:_authToken=%s\n" "${AIRLOCK_TOKEN}" > /tmp/.npmrc) && \
    BUNDLED_NPM="$(npm --version)" && \
    TARGET_NPM="$(npm --userconfig=/tmp/.npmrc view npm versions --json | node -e 'const fs=require("fs"),b=process.argv[1],p=v=>v.split(".").map(Number),c=(x,y)=>{for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;};const raw=JSON.parse(fs.readFileSync(0,"utf8"));const vs=(Array.isArray(raw)?raw:[raw]).filter(v=>/^\d+\.\d+\.\d+$/.test(v)).sort((x,y)=>c(p(x),p(y)));const top=vs[vs.length-1]||b;console.log(c(p(top),p(b))>0?top:"");' "${BUNDLED_NPM}")" && \
    if [ -n "${TARGET_NPM}" ]; then \
        npm --userconfig=/tmp/.npmrc --cache /tmp/npm-cache install -g "npm@${TARGET_NPM}"; \
    fi && \
    FINAL_NPM="$(npm --version)" && \
    node -e 'const [a,b]=process.argv.slice(1).map(v=>v.split(".").map(Number));for(let i=0;i<3;i++){if(a[i]>b[i])process.exit(0);if(a[i]<b[i]){console.error(`npm downgraded from ${process.argv[2]} to ${process.argv[1]}`);process.exit(1);}}' "${FINAL_NPM}" "${BUNDLED_NPM}"

# Install Python (for Cloud Functions) and Java 25 (for emulators) from Airlock APT.
# Bootstrap a temporary CA bundle from Node's compiled-in roots because
# node:24-trixie-slim purges ca-certificates, and preserve debian.sources for
# downstream users extending this image.
RUN --mount=type=secret,id=airlock_token \
    set -e && \
    export DEBIAN_FRONTEND=noninteractive && \
    AIRLOCK_TOKEN="$(cat /run/secrets/airlock_token)" && \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        cp /etc/apt/sources.list.d/debian.sources /tmp/debian.sources.bak; \
    fi && \
    trap 'rm -rf /etc/apt/auth.conf /etc/apt/sources.list.d/airlock.list /tmp/airlock-ca.crt /var/lib/apt/lists/*; if [ -f /tmp/debian.sources.bak ]; then mv /tmp/debian.sources.bak /etc/apt/sources.list.d/debian.sources; fi' EXIT && \
    node -e 'require("fs").writeFileSync("/tmp/airlock-ca.crt", require("tls").rootCertificates.join("\n") + "\n")' && \
    chmod 644 /tmp/airlock-ca.crt && \
    (umask 077 && printf "machine us-apt.pkg.dev login oauth2accesstoken password %s\n" "${AIRLOCK_TOKEN}" > /etc/apt/auth.conf) && \
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* && \
    printf "deb [trusted=yes] https://us-apt.pkg.dev/projects/artifact-foundry-prod standard-debian-trixie-3p-l1 main\ndeb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://us-apt.pkg.dev/remote/artifact-foundry-prod/debian-3p-remote-trixie trixie main\ndeb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://us-apt.pkg.dev/remote/artifact-foundry-prod/debian-3p-remote-trixie-security trixie-security main\n" > /etc/apt/sources.list.d/airlock.list && \
    apt-get -o Acquire::https::CaInfo=/tmp/airlock-ca.crt update && \
    apt-get -o Acquire::https::CaInfo=/tmp/airlock-ca.crt install -y --no-install-recommends \
        ca-certificates \
        python3 \
        python3-pip \
        python3-venv \
        openjdk-25-jre-headless && \
    apt-get -o Acquire::https::CaInfo=/tmp/airlock-ca.crt upgrade -y && \
    apt-get clean

RUN mkdir -p /usr/local/node_packages/
COPY package.json firebase-tools*.tgz /usr/local/node_packages/

WORKDIR /usr/local/node_packages/
# Strip any bundled npm-shrinkwrap.json from the firebase-tools tarball before
# installing so npm/Arborist cannot follow "resolved": "https://registry.npmjs.org/..."
# URLs recorded inside the tarball, and verify via --loglevel=http that zero
# requests hit registry.npmjs.org.
RUN --mount=type=secret,id=airlock_token \
    set -e && \
    AIRLOCK_TOKEN="$(cat /run/secrets/airlock_token)" && \
    trap 'rm -rf /tmp/.npmrc /tmp/npm-cache /tmp/firebase-tools-pkg /tmp/firebase-tools-clean.tgz /tmp/npm-install.log /usr/local/node_packages/firebase-tools*.tgz' EXIT && \
    (umask 077 && printf "registry=https://us-npm.pkg.dev/artifact-foundry-prod/npm-3p-trusted/\n//us-npm.pkg.dev/artifact-foundry-prod/npm-3p-trusted/:always-auth=true\n//us-npm.pkg.dev/artifact-foundry-prod/npm-3p-trusted/:_authToken=%s\n" "${AIRLOCK_TOKEN}" > /tmp/.npmrc) && \
    if [ -n "${FIREBASE_TOOLS_TARBALL}" ]; then \
        SRC_TARBALL="/usr/local/node_packages/${FIREBASE_TOOLS_TARBALL}"; \
    else \
        if [ -n "${FIREBASE_TOOLS_VERSION}" ]; then \
            TARGET_VERSION="${FIREBASE_TOOLS_VERSION}"; \
        else \
            TARGET_VERSION="$(npm --userconfig=/tmp/.npmrc view firebase-tools versions --json | node -e 'const fs=require("fs"),p=v=>v.split(".").map(Number),c=(x,y)=>{for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;};const raw=JSON.parse(fs.readFileSync(0,"utf8"));const vs=(Array.isArray(raw)?raw:[raw]).filter(v=>/^\d+\.\d+\.\d+$/.test(v)).sort((x,y)=>c(p(x),p(y)));if(!vs.length)process.exit(1);console.log(vs[vs.length-1]);')"; \
        fi && \
        PACKED_TGZ="$(npm --userconfig=/tmp/.npmrc --cache /tmp/npm-cache pack "firebase-tools@${TARGET_VERSION}" --pack-destination /tmp | tail -n 1)" && \
        SRC_TARBALL="/tmp/${PACKED_TGZ}"; \
    fi && \
    mkdir -p /tmp/firebase-tools-pkg && \
    tar -xzf "${SRC_TARBALL}" -C /tmp/firebase-tools-pkg && \
    rm -f /tmp/firebase-tools-pkg/package/npm-shrinkwrap.json && \
    tar -czf /tmp/firebase-tools-clean.tgz -C /tmp/firebase-tools-pkg package && \
    rm -f "${SRC_TARBALL}" && \
    node -e 'const fs=require("fs"),pkg=JSON.parse(fs.readFileSync("package.json","utf8"));pkg.dependencies["firebase-tools"]="file:/tmp/firebase-tools-clean.tgz";fs.writeFileSync("package.json",JSON.stringify(pkg,null,2)+"\n");' && \
    (npm --userconfig=/tmp/.npmrc --cache /tmp/npm-cache --loglevel=http install --no-package-lock --registry=https://us-npm.pkg.dev/artifact-foundry-prod/npm-3p-trusted/ > /tmp/npm-install.log 2>&1 || { cat /tmp/npm-install.log; exit 1; }) && \
    cat /tmp/npm-install.log && \
    if grep -q "registry\.npmjs\.org" /tmp/npm-install.log; then \
        echo "ERROR: npm install fetched from registry.npmjs.org" >&2; \
        exit 1; \
    fi
RUN chmod -R 755 /usr/local/node_packages /usr/local/lib/node_modules
ENV PATH="/usr/local/node_packages/node_modules/.bin:${PATH}"

WORKDIR /

RUN set -e && \
    INSTALLED_VERSION="$(firebase --version)" && \
    echo "Installed firebase-tools version: ${INSTALLED_VERSION}" && \
    if [ -n "${FIREBASE_TOOLS_VERSION}" ] && [ "${INSTALLED_VERSION}" != "${FIREBASE_TOOLS_VERSION}" ]; then \
        echo "Expected firebase-tools ${FIREBASE_TOOLS_VERSION}, got ${INSTALLED_VERSION}" >&2; \
        exit 1; \
    fi && \
    python3 -m venv /tmp/venv-test && \
    rm -rf /tmp/venv-test && \
    java -version

RUN firebase setup:emulators:database && \
    firebase setup:emulators:firestore && \
    firebase setup:emulators:pubsub && \
    firebase setup:emulators:storage && \
    firebase setup:emulators:dataconnect && \
    firebase setup:emulators:ui

ENTRYPOINT [ "firebase" ]