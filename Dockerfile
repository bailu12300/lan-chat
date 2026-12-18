FROM python:3.11-slim-bookworm

WORKDIR /app

COPY app/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY app/app.py ./app.py
COPY app/static ./static

ENV PORT=8444
EXPOSE 8444

CMD ["sh", "-c", "gunicorn app:app -w 1 -k gthread --threads 16 -b 0.0.0.0:${PORT} --certfile ${TLS_CERT} --keyfile ${TLS_KEY} --timeout 120 --access-logfile -"]
