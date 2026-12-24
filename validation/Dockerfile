FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1
COPY requirements.txt requirements-dev.txt /deps/
RUN python -m pip install --no-cache-dir -r /deps/requirements-dev.txt
WORKDIR /source
USER 65534:65534
ENTRYPOINT ["python", "-m", "unittest"]
