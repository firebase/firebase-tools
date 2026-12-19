FROM node:24-alpine AS app-env

# Make sure to get the latest version of npm before doing anything else, to avoid vulnerabilities in npm's bundled dependencies.
RUN npm install -g npm@latest

# Install Python (for Cloud Functions) and Java (for emulators) and pre-cache emulator dependencies.
RUN apk update && \
    apk add --no-cache python3 openjdk25-jre-headless bash && \
    apk upgrade && \
    wget https://bootstrap.pypa.io/get-pip.py && \
    python3 get-pip.py --no-cache-dir --break-system-packages --root-user-action=ignore && \
    rm get-pip.py && \
    rm -rf /usr/lib/python*/ensurepip && \
    rm -rf /var/cache/apk/*


RUN mkdir -p /usr/local/node_packages/
COPY package.json /usr/local/node_packages/
COPY package-lock.json /usr/local/node_packages/

WORKDIR /usr/local/node_packages/
RUN npm install && npm update
RUN chmod -R 755 /usr/local/node_packages /usr/local/lib/node_modules
ENV PATH="/usr/local/node_packages/node_modules/.bin:${PATH}"

WORKDIR /

RUN firebase setup:emulators:database && \
    firebase setup:emulators:firestore && \
    firebase setup:emulators:pubsub && \
    firebase setup:emulators:storage && \
    firebase setup:emulators:dataconnect && \
    firebase setup:emulators:ui

ENTRYPOINT [ "firebase" ]