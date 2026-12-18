# mosquito on Render: the 60 KB static no-libc agent binary + a stdlib-only
# Python wrapper. No compiler, no packages, no TLS in the image — the agent
# keeps its "zero dependencies" story (TLS still delegated to the host's curl,
# which Render's base image has; NIM's endpoint is https so curl must exist).
FROM python:3.12-alpine

COPY mosquito /usr/local/bin/mosquito
COPY server.py /app/server.py
COPY ui /app/ui
RUN chmod +x /usr/local/bin/mosquito && apk add --no-cache curl >/dev/null

WORKDIR /app
ENV MOSQ_PROVIDER=nvidia
EXPOSE 10000
CMD ["python3", "-u", "server.py"]
