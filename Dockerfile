FROM php:8.2-cli

RUN apt-get update && apt-get install -y --no-install-recommends \
    libcurl4-openssl-dev \
    libonig-dev \
    libzip-dev \
    && docker-php-ext-install pdo_mysql mysqli curl mbstring zip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /var/www/html

COPY frontend/ ./frontend/
COPY backend/ ./backend/
COPY chrome_extension/ ./chrome_extension/
# Package only the verified artifacts required by the PHP model-evaluation
# endpoint. These files must remain from the same evaluated model run.
COPY python_ai/models/fake_review_model.pkl ./python_ai/models/fake_review_model.pkl
COPY python_ai/models/tfidf_vectorizer.pkl ./python_ai/models/tfidf_vectorizer.pkl
COPY python_ai/models/training_metrics.json ./python_ai/models/training_metrics.json
COPY router.php ./router.php

EXPOSE 8080

CMD ["sh", "-c", "php -S 0.0.0.0:${PORT:-8080} -t frontend router.php"]
