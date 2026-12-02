# Phil itself: the Python engine plus the spike runner, installed from the wheel make-wheel.sh copies in.
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM python:3.14-slim
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
COPY wheels/ /wheels/
# The exact versions in uv.lock (make-wheel.sh exports them), then Phil itself without resolving again.
RUN pip install --no-cache-dir -r /wheels/requirements.txt && pip install --no-cache-dir --no-deps /wheels/*.whl
COPY phil_spike/ /app/phil_spike/
COPY start-run.sh /app/start-run.sh
WORKDIR /app
CMD ["sleep", "infinity"]
