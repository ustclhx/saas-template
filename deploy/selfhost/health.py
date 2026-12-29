#!/usr/bin/env python3
"""有界 readiness 门与发布后的定价页检查；响应原文与驱动异常永不进入发布日志。"""
import datetime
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
            except (OSError, ValueError, TypeError, AttributeError, KeyError, subprocess.SubprocessError):
                results[name] = {}
                versions[name] = None
        if all(ready(results.get(name, {}), sha) for name in ['web', 'jobs']):
            write(json.dumps({'event': 'selfhost.health.ready', 'target': sha, **versions}))
            return True
        write(json.dumps({'event': 'selfhost.health.wait', 'target': sha, **versions}))
        time.sleep(min(interval, max(0, deadline - time.monotonic())))
    write(json.dumps({'event': 'selfhost.health.failed', 'target': sha, **versions}))
    return False


# 定价页检查：访问与重试在这里，判断 HTML 的规则只有一份（scripts/deploy/pricing-html.mjs，随发布包带上），
# 由调用方交给 web 容器里的 Node 执行。流程与 scripts/deploy/check-pricing-html.mjs 相同，改一处时两边一起改。

WRONG_VERSION = '线上已是别的版本，要重新发布目标提交'
PREVIEW_FIX = '预告价格写在代码里：内容不对的，改好后要重新发布'


def check_pricing(base_url, sha, inspect, env=None, attempts=10, interval=10, fetch=curl, write=print):
    """不执行脚本，各语言定价页都要看得到价格；返回问题清单，空清单表示通过或已写明跳过。

    开始和结束各读一次健康接口：线上不是目标提交时只返回 WRONG_VERSION；只公开预告价格的站没通过时，末尾附 PREVIEW_FIX。
    `inspect` 接收 HTML、该入口的语言与是不是预告价格（取自健康接口），
    返回 {}（通过）、{'empty': True} 或 {'problem': 原因}。"""
    left = attempts

    def settle(visit):
        nonlocal left
        while True:
            try:
                result = visit()
            except (OSError, ValueError, TypeError, AttributeError, KeyError, subprocess.SubprocessError):
                result = {'problem': '打不开'}
            left -= 1
            if 'problem' not in result or left <= 0:
                return result
            time.sleep(interval)

    def health():
        response = fetch(base_url + '/api/health', 20, env, 65536)
        if response is None:
            return {'problem': '打不开'}
        body = json.loads(response[1])
        if body.get('version') != sha:
            return {'wrong': True}
        pages = body.get('pricing', {}).get('pages')
        if not isinstance(pages, list) or not all(
                re.fullmatch(r'/[A-Za-z0-9/-]*', page['path']) and re.fullmatch(r'[A-Za-z0-9-]+', page['lang'])
                for page in pages):
            return {'problem': '没有列出定价页地址'}
        return {'pages': pages}

    def page(path, lang, preview):
        response = fetch(base_url + path, 20, env, 4 * 1024 * 1024)
        if response is None:
            return {'problem': '打不开'}
        if response[0] != 200:
            return {'problem': f'返回 {response[0]}'}
        return inspect(response[1], lang, preview)

    start = settle(health)
    if 'wrong' in start:
        return [WRONG_VERSION]
    if 'problem' in start:
        return ['/api/health：' + start['problem']]
    results = {}
    for entry in start['pages']:
        left = max(left, 1)
        results[entry['path']] = settle(lambda entry=entry: page(entry['path'], entry['lang'], entry.get('preview') is True))
    left = max(left, 3)
    end = settle(health)
    if 'wrong' in end:
        return [WRONG_VERSION]
    problems = [f"{path}：{result['problem']}" for path, result in results.items() if 'problem' in result]
    if 'problem' in end:
        problems.append('/api/health：' + end['problem'])
    empty = [path for path, result in results.items() if result.get('empty')]
    if not problems and len(empty) == len(results):
        reason = '正式目录里还没有带价格的公开套餐' if results else '健康接口说明没有定价页（关闭了计费且没开预告价格，或关闭了营销页）'
        write(json.dumps({'event': 'selfhost.pricing.skipped', 'reason': reason}, ensure_ascii=False))
        return []
    if len(empty) < len(results):
        problems += [f'{path}：目录是空的，别的语言有价格' for path in empty]
    if not problems:
        write(json.dumps({'event': 'selfhost.pricing.ready'}))
    elif any(entry.get('preview') is True for entry in start['pages']):
        problems.append(PREVIEW_FIX)
    return problems
