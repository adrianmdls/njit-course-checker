# Run inside the disposable frontend container. The extra Nginx server echoes
# the headers that Express would receive from the real frontend template.
set -eu

proxy_dir=$(mktemp -d)
cleanup() {
    if [ -f "$proxy_dir/nginx.pid" ]; then
        nginx -e stderr -p "$proxy_dir/" -c nginx.conf -s quit
    fi
    rm -rf -- "$proxy_dir"
}
trap cleanup EXIT

export API_UPSTREAM=127.0.0.1:19081 API_RESOLVER=127.0.0.11 API_SCHEME=http
export API_HOST=demo.cloudfront.net
export ALB_REAL_IP_DIRECTIVES='set_real_ip_from 127.0.0.1;'
export ALB_TRUSTED_NETWORKS='127.0.0.1 1;'

{
    printf 'pid nginx.pid;\nevents {}\nhttp {\naccess_log off;\n'
    envsubst '${API_UPSTREAM} ${API_RESOLVER} ${API_SCHEME} ${API_HOST} ${ALB_REAL_IP_DIRECTIVES} ${ALB_TRUSTED_NETWORKS}' \
        < /etc/nginx/templates/default.conf.template | sed 's/listen 80;/listen 127.0.0.1:19080;/'
    cat <<'EOF'
    server {
        listen 127.0.0.1:19081;
        return 200 "$http_x_forwarded_for|$http_x_forwarded_proto|$http_host|$http_x_forwarded_host|$http_forwarded|$http_x_forwarded_port|$http_x_real_ip|$http_cloudfront_forwarded_proto|$http_cloudfront_viewer_address";
    }
}
EOF
} > "$proxy_dir/nginx.conf"

nginx -e stderr -p "$proxy_dir/" -c nginx.conf

probe() {
    curl --fail --silent --show-error --max-time 5 --write-out '\n' \
        -H 'Host: supplied.invalid' \
        -H 'X-Forwarded-Host: supplied.invalid' \
        -H 'Forwarded: for=192.0.2.99;proto=https' \
        -H 'X-Real-IP: 192.0.2.99' \
        -H 'X-Forwarded-Port: 443' \
        -H 'X-Forwarded-Proto: https' \
        -H 'CloudFront-Viewer-Address: 192.0.2.99:49152' \
        "$@" http://127.0.0.1:19080/api/test
}

probe -H 'X-Forwarded-For: 192.0.2.99, 198.51.100.10' -H 'CloudFront-Forwarded-Proto: https'
probe -H 'X-Forwarded-For: 192.0.2.99, 2001:db8::beef' -H 'CloudFront-Forwarded-Proto: https'
probe -H 'X-Forwarded-For: 192.0.2.99, 198.51.100.10' -H 'CloudFront-Forwarded-Proto: http'
probe -H 'X-Forwarded-For: 192.0.2.99, 198.51.100.10'
probe --interface 127.0.0.2 -H 'X-Forwarded-For: 192.0.2.99' -H 'CloudFront-Forwarded-Proto: https'
