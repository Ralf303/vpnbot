# Use the verified running base only when the runtime dependencies are unchanged.
ARG BASE
FROM ${BASE}
COPY dist/ /app/dist/
COPY prisma/ /app/prisma/
COPY prisma.config.ts /app/prisma.config.ts
USER node
ARG REVISION
LABEL org.opencontainers.image.revision=${REVISION}
