#!/usr/bin/env python3
"""有界 readiness 门与发布后的定价页检查；响应原文与驱动异常永不进入发布日志。"""
import datetime
import html
import json
import re
import subprocess
import time
import urllib.parse

SHA = re.compile(r'^[a-f0-9]{40}$')


def observed_sha(value):
    return value if isinstance(value, str) and SHA.fullmatch(value) else None


def ready(response, sha):
    body = response.get('body', {})
    if not isinstance(body, dict):
        return False
    if response.get('status') != 200 or body.get('status') != 'ok' or body.get('version') != sha:
        return False
    if any(not isinstance(body.get(name), dict) or body[name].get('status') != 'up'
           for name in ['db', 'cache', 'queue', 'scheduler']):
        return False
    try:
        heartbeat = datetime.datetime.fromisoformat(body['jobs']['lastCronAt'].replace('Z', '+00:00'))
        if heartbeat.tzinfo is None:
            return False
        age = time.time() - heartbeat.timestamp()
        return 0 <= age <= 600
    except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
        return False


def curl(url, timeout, env=None, max_bytes=65536):
    parsed = urllib.parse.urlsplit(url)
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError('health URL must not contain credentials, query or fragment')
    if parsed.scheme != 'https' and not (parsed.scheme == 'http' and parsed.hostname in ['localhost', '127.0.0.1', '::1']):
        raise ValueError('public health requires HTTPS; HTTP only for loopback fixtures')
    # curl 默认验证 TLS；每一请求同时受连接与整体期限约束，不跟随重定向。
    result = subprocess.run(['curl', '--silent', '--connect-timeout', str(min(3, timeout)),
                             '--max-time', str(timeout), '--max-filesize', str(max_bytes),
                             '--write-out', '\n%{http_code}', url],
                            capture_output=True, timeout=timeout + 1, env=env)
    if result.returncode or len(result.stdout) > max_bytes + 4:
        return None
    payload, status = result.stdout.rsplit(b'\n', 1)
    return int(status), payload


def public_probe(url, timeout, env=None):
    result = curl(url, timeout, env)
    return {} if result is None else {'status': result[0], 'body': json.loads(result[1])}


def wait_health(sha, web_probe, jobs_probe, timeout=360, interval=5, write=print):
    if not SHA.fullmatch(sha) or timeout <= 0 or interval <= 0:
        raise ValueError('invalid health target or wait bounds')
    deadline = time.monotonic() + timeout
    versions = {'web': None, 'jobs': None}
    while time.monotonic() < deadline:
        results = {}
        for name, probe in [('web', web_probe), ('jobs', jobs_probe)]:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                results[name] = probe(min(8, remaining))
                versions[name] = observed_sha(results[name].get('body', {}).get('version'))
            except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
                results[name] = {}
                versions[name] = None
        if all(ready(results.get(name, {}), sha) for name in ['web', 'jobs']):
            write(json.dumps({'event': 'selfhost.health.ready', 'target': sha, **versions}))
            return True
        write(json.dumps({'event': 'selfhost.health.wait', 'target': sha, **versions}))
        time.sleep(min(interval, max(0, deadline - time.monotonic())))
    write(json.dumps({'event': 'selfhost.health.failed', 'target': sha, **versions}))
    return False


# 以下与仓库的 scripts/deploy/check-pricing-html.mjs 是同一套判断（服务器上没有 Node）；改规则时两边一起改，
# test_deploy.py 用同一份样例核对两边结论一致。

def attribute(tag, name):
    found = re.search(r'\s' + name + r'\s*=\s*["\']?([^"\'\s>]*)', tag, re.I)
    return found and found.group(1)


def tags(page, name):
    return re.findall(r'<' + name + r'\b[^>]*>', page, re.I)


def offer_prices(page):
    prices = []

    def collect(value):
        if isinstance(value, dict):
            if value.get('@type') == 'Offer':
                prices.append(str(value.get('price')))
            value = list(value.values())
        if isinstance(value, list):
            for item in value:
                collect(item)

    for body in re.findall(r'<script\b[^>]*application/ld\+json[^>]*>(.*?)</script\s*>', page, re.I | re.S):
        try:
            collect(json.loads(body))
        except ValueError:
            pass
    return prices


def amount_shown(text, price):
    digits = re.sub(r"(?<=\d)[.,'’\s](?=\d)", '', text)
    whole, _, cents = price.partition('.')
    forms = [whole + cents] + ([whole] if not cents.strip('0') else [])
    return re.search(r'(?<!\d)(?:' + '|'.join(map(re.escape, forms)) + r')(?!\d)', digits) is not None


def inspect_pricing_html(page):
    """返回 (结论, 说明)：ready 看得到全部价格；empty 还没有带价格的公开套餐；problem 看不到价格。"""
    area = next((tag for tag in tags(page, 'section') if attribute(tag, 'data-pricing-state')), None)
    if area and attribute(area, 'data-pricing-state') != 'ready':
        return 'problem', '一直读不到正式目录，页面停在加载态'
    if area and attribute(area, 'data-pricing-plans') == '0':
        return 'empty', '正式目录里还没有带价格的公开套餐'
    prices = offer_prices(page)
    if not prices:
        return 'problem', '有带价格的公开套餐，但结构化数据里没有报价'
    text = re.sub(r'<(script|style|noscript|template)\b[^>]*>.*?</\1\s*>', ' ', page, flags=re.I | re.S)
    text = html.unescape(re.sub(r'<[^>]*>', ' ', re.sub(r'<!--.*?-->', '', text, flags=re.S)))
    missing = [price for price in prices if not amount_shown(text, price)]
    return ('problem', '页面文字里看不到这些报价：' + '、'.join(missing)) if missing else ('ready', '')


def pricing_pages(page):
    """页面自己列出的各语言地址（同一站点的），不含 /pricing 本身。"""
    links = tags(page, 'link')
    canonical = next((attribute(tag, 'href') for tag in links if attribute(tag, 'rel') == 'canonical'), None)
    origin = canonical and urllib.parse.urlsplit(canonical)[:2]
    found = []
    for tag in links:
        if attribute(tag, 'rel') == 'alternate' and attribute(tag, 'hreflang'):
            url = urllib.parse.urlsplit(attribute(tag, 'href') or '')
            if url[:2] == origin and url.path != '/pricing' and url.path not in found:
                found.append(url.path)
    return found


def check_pricing(base_url, env=None, attempts=10, interval=10, fetch=curl, write=print):
    """不执行脚本，各语言定价页都要看得到价格；返回问题清单，空清单表示通过或已写明跳过。"""
    left = attempts

    def settle(path):
        nonlocal left
        while True:
            page = ''
            try:
                result = fetch(base_url + path, 20, env, 4 * 1024 * 1024)
                if result is None:
                    outcome = 'problem', '打不开'
                elif result[0] == 404:
                    outcome = 'missing', '没有定价页（关闭了计费或营销页）'
                elif result[0] != 200:
                    outcome = 'problem', f'返回 {result[0]}'
                else:
                    page = result[1].decode('utf-8', 'replace')
                    outcome = inspect_pricing_html(page)
            except (OSError, ValueError, subprocess.SubprocessError):
                outcome = 'problem', '打不开'
            left -= 1
            if outcome[0] != 'problem' or left <= 0:
                return page, outcome
            time.sleep(interval)

    page, (state, reason) = settle('/pricing')
    if state in ['missing', 'empty']:
        write(json.dumps({'event': 'selfhost.pricing.skipped', 'reason': reason}, ensure_ascii=False))
        return []
    problems = [f'/pricing：{reason}'] if state == 'problem' else []
    for path in pricing_pages(page):
        left = max(left, 1)
        _, (state, reason) = settle(path)
        if state in ['problem', 'missing']:
            problems.append(f"{path}：{'返回 404' if state == 'missing' else reason}")
    if not problems:
        write(json.dumps({'event': 'selfhost.pricing.ready'}))
    return problems
