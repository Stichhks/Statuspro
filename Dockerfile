FROM node:22-slim

# ffmpeg (merging HD video, live recording) + the latest yt-dlp standalone binary
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app
COPY server.js index.html ./

ENV PORT=10000 \
    JS_RUNTIME=node \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    DOWNLOAD_DIR=/tmp/statuspro
EXPOSE 10000

# update yt-dlp on every start (sites change often), then run the server
CMD ["sh", "-c", "yt-dlp -U >/dev/null 2>&1 || true; exec node server.js"]
