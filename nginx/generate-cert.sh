#!/bin/sh
set -e

if [ ! -f /etc/nginx/certs/cert.pem ]; then
    openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
        -keyout /etc/nginx/certs/key.pem -out /etc/nginx/certs/cert.pem \
        -subj "/CN=aieyes"
fi
