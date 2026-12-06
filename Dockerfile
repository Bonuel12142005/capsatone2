FROM php:8.2-cli

RUN apt-get update && apt-get install -y --no-install-recommends \
    libcurl4-openssl-dev \
    libonig-dev \
    libzip-dev \
    libjpeg62-turbo-dev \
    libpng-dev \
    && docker-php-ext-configure gd --with-jpeg \
    && docker-php-ext-install pdo_mysql mysqli curl mbstring zip gd \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /var/www/html

COPY frontend/ ./frontend/
COPY backend/ ./backend/
COPY database/migrations/20261021_add_notification_center.sql database/migrations/20261021_add_scan_request_id.sql database/migrations/20261021_add_scan_review_ids.sql database/migrations/20261022_add_scan_uncertain_count.sql database/migrations/20261124_add_otp_purpose.php database/migrations/20261124_add_otp_purpose.sql database/migrations/20261129_add_ai_retrain_jobs.sql database/migrations/20261201_create_google_extension_oauth_transactions.sql database/migrations/20261203_create_billing_foundation.sql database/migrations/20261203_seed_billing_plan_identities.sql database/migrations/20261204_restrict_billing_actor_deletion.sql database/migrations/20261205_unique_billing_proof_sha256.sql ./database/migrations/
COPY chrome_extension/ ./chrome_extension/
# Package only the verified artifacts required by the PHP model-evaluation
# endpoint. These files must remain from the same evaluated model run.
COPY python_ai/models/fake_review_model.pkl ./python_ai/models/fake_review_model.pkl
COPY python_ai/models/tfidf_vectorizer.pkl ./python_ai/models/tfidf_vectorizer.pkl
COPY python_ai/models/training_metrics.json ./python_ai/models/training_metrics.json
COPY router.php ./router.php

EXPOSE 8080

CMD ["sh", "-c", "php -S 0.0.0.0:${PORT:-8080} -t frontend router.php"]
