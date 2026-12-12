# Dev container: all Node code (npm, tsx, tsc, CLI, eval) runs here, not on the host.
# The source and .env are NOT copied in; compose mounts the project folder at /app at run time.
FROM node:22-slim

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

WORKDIR /app
RUN chown node:node /app

# Non-root user that ships with the official image.
USER node

CMD ["bash"]
