import contextlib
import datetime
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).parent))
import deploy
import health
from release.bundle import SERVICE_ENV

A = 'a' * 40
B = 'b' * 40
C = 'c' * 40


def response(sha=A, status=200):
    body = {'status': 'ok', 'version': sha, 'jobs': {'lastCronAt': datetime.datetime.now(datetime.timezone.utc).isoformat()},
            **{name: {'status': 'up'} for name in ['db', 'cache', 'queue', 'scheduler']}}
    return {'status': status, 'body': body}


class HealthTest(unittest.TestCase):
    def test_release_probe_uses_explicit_environment_instead_of_ssh_login_proxy(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(response()['body']).encode())
            def log_message(self, *_args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with patch.dict(os.environ, {'http_proxy': 'http://127.0.0.1:1', 'no_proxy': '', 'NO_PROXY': ''}):
                probe = health.public_probe(f'http://127.0.0.1:{server.server_port}', 1,
                                            env={'PATH': os.environ['PATH']})
                self.assertTrue(health.ready(probe, A))
        finally:
            server.shutdown()
            server.server_close()

    def test_old_sha_503_and_jobs_mismatch_wait_then_success_without_body_leak(self):
        steps = iter([response(B), response(A, 503), response(A), response(A)])
        jobs = iter([response(A), response(A), response(B), response(A)])
        lines = []
        self.assertTrue(health.wait_health(A, lambda _: next(steps), lambda _: next(jobs),
                                          timeout=1, interval=0.01, write=lines.append))
        self.assertEqual(len(lines), 4)
        self.assertEqual(json.loads(lines[-1])['event'], 'selfhost.health.ready')
        self.assertTrue(all(set(json.loads(line)) == {'event', 'target', 'web', 'jobs'} for line in lines))

    def test_real_http_invalid_half_open_and_wrong_sha_stay_bounded(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == '/hang':
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'{"private":"sentinel"')
                    self.wfile.flush()
                    time.sleep(0.4)
                else:
                    self.send_response(200)
                    self.end_headers()
                    body = response(B)['body']
                    body['password'] = 'secret-sentinel'
                    self.wfile.write(json.dumps(body).encode())
            def log_message(self, *_args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for path in ['/hang', '/old']:
                lines = []
                start = time.monotonic()
                self.assertFalse(health.wait_health(A,
                    lambda timeout: health.public_probe(f'http://127.0.0.1:{server.server_port}{path}', timeout),
                    lambda _: response(A), timeout=0.15, interval=0.01, write=lines.append))
                self.assertLess(time.monotonic() - start, 0.6)
                self.assertNotIn('sentinel', ''.join(lines))
                self.assertNotIn('password', ''.join(lines))
        finally:
            server.shutdown()
            server.server_close()

    def test_all_dependencies_and_fresh_success_heartbeat_required(self):
        for name in ['db', 'cache', 'queue', 'scheduler']:
            value = response()
            value['body'][name]['status'] = 'down'
            self.assertFalse(health.ready(value, A))
        for at in [None, 'invalid', '2020-01-01T00:00:00Z']:
            value = response()
            value['body']['jobs']['lastCronAt'] = at
            self.assertFalse(health.ready(value, A))


def pricing_health(sha=A, pages=('/pricing', '/zh/pricing'), status=200):
    return status, json.dumps({'version': sha, 'pricing': {'pages': [{'path': page, 'lang': 'zh' if page.startswith('/zh/') else 'en'} for page in pages]}}).encode()


class PricingTest(unittest.TestCase):
    """页面内容用结论代替：判断 HTML 的规则由 scripts/deploy/check-pricing-html.test.mjs 覆盖。"""

    def check(self, pages):
        visits, lines = [], []
        languages = self.languages = []

        def fetch(url, _timeout, _env, _limit):
            path = url.removeprefix('https://site.example')
            visits.append(path)
            steps = pages.get(path, [(404, b'')])
            step = steps.pop(0) if len(steps) > 1 else steps[0]
            return (200, json.dumps(step).encode()) if isinstance(step, dict) else step

        def inspect(html, lang, preview):
            languages.append(lang)
            self.preview = preview
            return json.loads(html)

        problems = health.check_pricing('https://site.example', A, inspect, attempts=3, interval=0,
                                        fetch=fetch, write=lines.append)
        return problems, visits, [json.loads(line) for line in lines]

    def test_retries_until_prices_appear_and_checks_every_listed_locale(self):
        problems, visits, events = self.check({'/api/health': [pricing_health()], '/zh/pricing': [{}],
                                               '/pricing': [None, {}]})
        self.assertEqual((problems, visits), ([], ['/api/health', '/pricing', '/pricing', '/zh/pricing', '/api/health']))
        self.assertEqual(self.languages, ['en', 'zh'])
        self.assertEqual(events, [{'event': 'selfhost.pricing.ready'}])

        self.assertIs(self.preview, False)

    def test_preview_prices_use_preview_rules_and_ask_to_release_again(self):
        listed = (200, json.dumps({'version': A, 'pricing': {'pages': [{'path': '/pricing', 'lang': 'en', 'preview': True}]}}).encode())
        for step, expected in [({}, []), ({'problem': '有购买入口'}, ['/pricing：有购买入口', health.PREVIEW_FIX])]:
            problems, _, _ = self.check({'/api/health': [listed], '/pricing': [step]})
            self.assertEqual((problems, self.preview), (expected, True))

    def test_any_locale_without_prices_fails_including_missing_and_empty_ones(self):
        for step, reason in [({'problem': '缺价格'}, '缺价格'), ((404, b''), '返回 404'),
                             ((302, b''), '返回 302'), ({'empty': True}, '目录是空的，别的语言有价格')]:
            problems, _, events = self.check({'/api/health': [pricing_health()], '/pricing': [{}], '/zh/pricing': [step]})
            self.assertEqual((problems, events), (['/zh/pricing：' + reason], []))

    def test_other_version_at_start_or_end_fails_even_when_prices_are_visible(self):
        for steps in [[pricing_health(B)], [pricing_health(status=503), pricing_health(B)]]:
            problems, _, events = self.check({'/api/health': steps, '/pricing': [{}], '/zh/pricing': [{}]})
            self.assertEqual((problems, events), ([health.WRONG_VERSION], []))

    def test_skips_only_when_health_lists_no_page_or_every_catalog_is_empty(self):
        for pages in [{'/api/health': [pricing_health(pages=[])]},
                      {'/api/health': [pricing_health()], '/pricing': [{'empty': True}], '/zh/pricing': [{'empty': True}]}]:
            problems, _, events = self.check(pages)
            self.assertEqual((problems, [event['event'] for event in events]), ([], ['selfhost.pricing.skipped']))
            self.assertTrue(events[0]['reason'])
        # 健康接口读不出地址不是跳过的依据
        problems, _, events = self.check({'/api/health': [(200, json.dumps({'version': A}).encode())]})
        self.assertEqual((problems, events), (['/api/health：没有列出定价页地址'], []))

    @unittest.skipUnless(shutil.which('node'), 'node unavailable')
    def test_rules_from_the_bundle_run_in_the_web_container_with_html_on_stdin(self):
        with tempfile.TemporaryDirectory() as temporary:
            rules = Path(__file__).resolve().parents[2] / 'scripts/deploy/pricing-html.mjs'
            shutil.copy2(rules, Path(temporary) / deploy.PRICING_RULES)
            compose = deploy.Compose.__new__(deploy.Compose)
            compose.args, compose.env, compose.directory, compose.bundle = ['docker', 'compose'], None, None, Path(temporary)

            def run(args, *, input=None, **_options):
                self.assertEqual(args[:6], ['docker', 'compose', 'exec', '-T', 'web', 'node'])
                return subprocess.run(args[5:], input=input, capture_output=True, timeout=30, check=True).stdout.decode()

            offer = '<script type="application/ld+json">{"@type":"Offer","price":"19.00","priceCurrency":"USD"}</script>'
            page = '<html lang="en"><section data-pricing-state="ready" data-pricing-plans="1">%s</section>' + offer
            with patch.object(deploy, 'run', run):
                self.assertEqual(compose.inspect_pricing((page % '$19').encode(), 'en'), {})
                self.assertIn('USD 19.00', compose.inspect_pricing((page % '19').encode(), 'en')['problem'])
                self.assertIn('页面语言', compose.inspect_pricing((page % '$19').encode(), 'zh')['problem'])
                self.assertIn('预告价格', compose.inspect_pricing((page % '$19').encode(), 'en', True)['problem'])
            with patch.object(deploy, 'run', side_effect=deploy.DeploymentError('withheld')):
                self.assertIn('problem', compose.inspect_pricing(b'', 'en'))


class ComposeTest(unittest.TestCase):
    def test_verified_external_s3_plan_accepts_digit_filename_but_rejects_unlisted_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / '.env').write_text('APP_URL=https://example.com\n')
            (directory / '.env').chmod(0o600)
            (directory / '.env.example').write_text('APP_URL=https://example.com\n')
            files = ['compose.yaml', 'compose.s3.yaml', 'compose.backup.yaml', 'compose.replica.yaml']
            images = {name: f'registry.example/{name}@sha256:{"a" * 64}'
                      for name in ['postgres', 'valkey', 'migrate', 'web', 'jobs']}
            release = {'images': images, 'files': dict.fromkeys(files)}
            config = {'name': 'isolated', 'services': {
                name: {'image': image, 'user': '1000:1000', 'networks': {'data': {}}}
                for name, image in images.items()}}

            # 保留真实 Compose 计划校验，仅替代外部 CLI 的配置输出；不运行 pull/up。
            with patch.object(deploy, 'run', side_effect=[json.dumps(config), '']) as command:
                compose = deploy.Compose(directory, directory, release, files, ['.env'])
                self.assertEqual(compose.project, 'isolated')
                rendered = command.call_args_list[0].args[0]
                self.assertIn(str(directory / 'compose.s3.yaml'), rendered)

            for name in ['compose.private2.yaml', '../compose.s3.yaml']:
                with self.subTest(name=name), patch.object(deploy, 'run') as command:
                    # 即使出现在清单中，目录穿越仍须拒绝；普通文件仍须属于清单。
                    candidate = {**release, 'files': {**release['files'], '../compose.s3.yaml': None}}
                    with self.assertRaisesRegex(deploy.DeploymentError, 'verified bundle'):
                        deploy.Compose(directory, directory, candidate, ['compose.yaml', name], ['.env'])
                    command.assert_not_called()


class DeployTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = Path(self.tmp.name).resolve()
        (self.directory / 'releases').mkdir()
        (self.directory / 'release-state').mkdir()
        self.statefile = self.directory / 'release-state/state.json'
        self.releases = {A: {'sha': A, 'images': {}, 'rollbackCompatibleWith': []},
                         B: {'sha': B, 'images': {}, 'rollbackCompatibleWith': [A]}}
        self.commands = []
        self.failure = None
        self.config = {'services': {name: {'image': name, 'environment': {'APP_URL': 'https://example.com'}}
                                   for name in ['postgres', 'valkey', 'migrate', 'web', 'jobs']}}
        owner = self
        class FakeCompose:
            def __init__(self, directory, bundle, release, files, env_files, runtime=None):
                self.config = owner.config
                self.project = 'isolated'
                self.env = {}
                self.runtime = {}
            inspect_pricing = None
            def __call__(self, *args, **kwargs):
                owner.commands.append(args)
                if args[0] == owner.failure or ('--exit-code-from' in args and owner.failure == 'migration'):
                    raise deploy.DeploymentError('command failed; sentinel withheld')
                return ''
            def stop_apps(self):
                owner.commands.append(('drain',))
            def jobs_probe(self, timeout):
                return response(B)
        self.patches = [patch.object(deploy, 'Compose', FakeCompose),
                        patch.object(deploy, 'verify_bundle', lambda path, sha, **_: self.releases[sha]),
                        patch.object(deploy, 'import_bundle', lambda directory, path, sha, _: (directory / 'releases' / sha, self.releases[sha])),
                        patch.object(deploy, 'run', lambda *_args, **_: json.dumps([{'Config': {'Labels': {'org.opencontainers.image.revision': B}}}])),
                        patch.object(deploy, 'wait_health', return_value=True),
                        patch.object(deploy, 'check_pricing', side_effect=lambda *_args, **_: self.pricing)]
        self.pricing = []
        for sha in [A, B]:
            (self.directory / 'releases' / sha).mkdir()
            (self.directory / 'releases' / sha / deploy.PRICING_RULES).write_text('')
        for mock in self.patches:
            mock.start()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(lambda: [mock.stop() for mock in reversed(self.patches)])
        self.plan = {'sha': A, 'files': ['compose.yaml'], 'envFiles': ['.env']}
        deploy.atomic_json(self.statefile, {'project': 'isolated', 'successful': self.plan, 'attempted': self.plan})
        self.args = SimpleNamespace(dir=str(self.directory), sha=B, rollback=None, bundle=str(self.directory),
                                    fixture=True, compose_file=[], env_file=[], health_timeout=1)

    def test_upgrade_forces_migration_after_drain_and_keeps_previous_success(self):
        deploy.local(self.args)
        self.assertLess(self.commands.index(('pull',)), self.commands.index(('drain',)))
        migrate = next(i for i, command in enumerate(self.commands) if '--exit-code-from' in command)
        start = next(i for i, command in enumerate(self.commands) if command == ('up', '-d', '--no-deps', 'web', 'jobs'))
        self.assertLess(self.commands.index(('drain',)), migrate)
        self.assertLess(migrate, start)
        state = json.loads(self.statefile.read_text())
        self.assertEqual(state['successful']['sha'], B)
        self.assertEqual(state['previous']['sha'], A)

    def test_missing_prices_fail_after_release_is_recorded_and_never_suggest_rollback(self):
        self.pricing = ['/zh/pricing：缺价格']
        with self.assertRaises(deploy.PricingError) as raised:
            deploy.local(self.args)
        for part in ['已经发布', '不会自动退回', '/zh/pricing：缺价格', '/api/health', '不用重新发布', f'check-pricing-html.mjs https://example.com {B}']:
            self.assertIn(part, str(raised.exception))
        # 版本已经记成功，之后仍能照常退回
        state = json.loads(self.statefile.read_text())
        self.assertEqual((state['successful']['sha'], state['previous']['sha']), (B, A))
        argv = ['deploy.py', '--local', '--dir', str(self.directory), '--sha', B, '--bundle', str(self.directory), '--fixture']
        errors = io.StringIO()
        with patch.object(sys, 'argv', argv), contextlib.redirect_stderr(errors):
            self.assertEqual(deploy.main(), deploy.PRICING_EXIT)
        self.assertIn('selfhost.pricing.failed', errors.getvalue())
        self.assertNotIn('Rollback', errors.getvalue())

    def test_wrong_preview_prices_ask_to_fix_the_content_and_release_again(self):
        self.pricing = ['/pricing：有购买入口', deploy.PREVIEW_FIX]
        with self.assertRaisesRegex(deploy.PricingError, '不会自动退回.*有购买入口.*重新发布') as raised:
            deploy.local(self.args)
        self.assertNotIn('不用重新发布', str(raised.exception))

    def test_other_version_after_release_asks_to_release_the_target_again(self):
        self.pricing = [deploy.WRONG_VERSION]
        with self.assertRaisesRegex(deploy.PricingError, '重新发布目标提交.*' + B) as raised:
            deploy.local(self.args)
        self.assertNotIn('不用重新发布', str(raised.exception))

    def test_rollback_to_release_without_pricing_check_is_an_explicit_skip(self):
        deploy.atomic_json(self.statefile, {'project': 'isolated', 'successful': self.plan, 'attempted': {**self.plan, 'sha': B}})
        (self.directory / 'releases' / A / deploy.PRICING_RULES).unlink()
        self.pricing = ['不该检查']
        self.args.rollback, self.args.sha, self.args.bundle = A, None, None
        output = io.StringIO()
        with patch.object(deploy, 'run', return_value=json.dumps([{'Config': {'Labels': {'org.opencontainers.image.revision': A}}}])), \
                contextlib.redirect_stdout(output):
            deploy.local(self.args)
        self.assertIn('selfhost.pricing.skipped', output.getvalue())

    def test_pull_failure_does_not_stop_apps_or_change_success_record(self):
        before = self.statefile.read_text()
        self.failure = 'pull'
        with self.assertRaises(deploy.DeploymentError):
            deploy.local(self.args)
        self.assertNotIn(('drain',), self.commands)
        self.assertEqual(self.statefile.read_text(), before)

    def test_failed_migration_blocks_apps_but_records_possibly_changed_schema(self):
        self.failure = 'migration'
        with self.assertRaises(deploy.DeploymentError):
            deploy.local(self.args)
        self.assertFalse(any(command[:4] == ('up', '-d', '--no-deps', 'web') for command in self.commands))
        state = json.loads(self.statefile.read_text())
        self.assertEqual(state['successful']['sha'], A)
        self.assertEqual(state['attempted']['sha'], B)

    def test_rollback_checks_failed_target_compatibility_before_any_mutation(self):
        deploy.atomic_json(self.statefile, {'project': 'isolated', 'successful': self.plan,
                           'attempted': {**self.plan, 'sha': B}})
        self.releases[B]['rollbackCompatibleWith'] = []
        self.args.rollback = A
        self.args.sha = None
        self.args.bundle = None
        with self.assertRaisesRegex(deploy.DeploymentError, 'NEW empty volume'):
            deploy.local(self.args)
        self.assertEqual(self.commands, [])

    def test_compatible_rollback_never_runs_old_migration_or_removes_volumes(self):
        deploy.atomic_json(self.statefile, {'project': 'isolated', 'successful': self.plan,
                           'attempted': {**self.plan, 'sha': B}})
        self.args.rollback = A
        self.args.sha = None
        self.args.bundle = None
        with patch.object(deploy, 'run', return_value=json.dumps([{'Config': {'Labels': {'org.opencontainers.image.revision': A}}}])):
            deploy.local(self.args)
        self.assertFalse(any('migrate' in command or 'down' in command for command in self.commands))
        # 真实状态会保留最后迁移版本，应用回滚不把schema记录改为旧代码。
        self.assertEqual(json.loads(self.statefile.read_text())['attempted']['sha'], A)


    def test_schema_identity_survives_application_rollback_for_later_compatibility_checks(self):
        self.releases[C] = {'sha': C, 'images': {}, 'rollbackCompatibleWith': []}
        self.releases[A]['rollbackCompatibleWith'] = [C]
        deploy.atomic_json(self.statefile, {'project': 'isolated', 'successful': self.plan,
                           'previous': {**self.plan, 'sha': C}, 'attempted': self.plan, 'schemaSha': B})
        self.args.rollback, self.args.sha, self.args.bundle = C, None, None
        with self.assertRaisesRegex(deploy.DeploymentError, 'NEW empty volume'):
            deploy.local(self.args)
        self.assertEqual(self.commands, [])


class RuntimeRecordTest(unittest.TestCase):
    def test_admin_list_and_rescue_switch_always_follow_current_env_file(self):
        names = ['postgres', 'valkey', 'migrate', 'web', 'jobs']
        config = {'name': 'isolated', 'networks': {}, 'services': {
            name: {'image': name, 'user': '1000:1000', 'networks': {'data': None}} for name in names}}
        values = 'APP_DOMAIN=app.example.com\nBOOTSTRAP_ADMIN_EMAILS=a@example.invalid\nADMIN_STEP_UP_RESCUE=1\n'
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp).resolve()
            (directory / '.env.example').write_text((Path(__file__).parent / '.env.example').read_text())
            (directory / '.env').write_text(values)
            (directory / '.env').chmod(0o600)
            release = {'images': {name: name for name in names}, 'files': ['compose.yaml']}
            with patch.object(deploy, 'run', lambda args, **_: values if '--environment' in args else json.dumps(config)):
                compose = deploy.Compose(directory, directory, release, ['compose.yaml'], ['.env'])
        # 回滚会用部署记录盖过 .env；这两项不进记录，已关闭的开关和已移出的邮箱才不会被带回来
        self.assertEqual(compose.runtime, {'APP_DOMAIN': 'app.example.com'})


    def test_old_records_never_restore_admin_list_or_rescue_switch(self):
        # 真实 Compose 只渲染配置；拉取、停止与启动都不执行。
        real_run, source = deploy.run, Path(__file__).parent
        for rollback in [True, False]:
            with self.subTest(rollback=rollback), tempfile.TemporaryDirectory() as tmp:
                directory = Path(tmp).resolve()
                (directory / 'release-state').mkdir()
                for sha in [A, B]:
                    bundle = directory / 'releases' / sha
                    bundle.mkdir(parents=True)
                    for name in ['compose.yaml', '.env.example', 'health.py']:
                        (bundle / name).write_bytes((source / name).read_bytes())
                # 当前 .env：名单已换人，救援开关已删除
                (directory / '.env').write_text((source / '.env.example').read_text()
                                                + '\nBOOTSTRAP_ADMIN_EMAILS=new@example.invalid\nADMIN_STEP_UP_RESCUE=\n')
                (directory / '.env').chmod(0o600)
                old = {'BOOTSTRAP_ADMIN_EMAILS': 'removed@example.invalid', 'ADMIN_STEP_UP_RESCUE': '1',
                       'APP_URL': 'https://recorded.example.invalid'}
                plans = {sha: {'sha': sha, 'files': ['compose.yaml'], 'envFiles': ['.env'], 'runtime': dict(old)}
                         for sha in [A, B]}
                statefile = directory / 'release-state/state.json'
                deploy.atomic_json(statefile, {'successful': plans[B], 'previous': plans[A],
                                               'attempted': plans[B], 'schemaSha': B})
                images = {name: f'registry.example/{name}@sha256:{"a" * 64}' for name in SERVICE_ENV}
                releases = {sha: {'sha': sha, 'images': images, 'files': ['compose.yaml'],
                                  'rollbackCompatibleWith': [A]} for sha in [A, B]}
                target = A if rollback else B
                rendered = []

                def run(args, **options):
                    if args[:2] == ['docker', 'compose'] and 'config' in args:
                        output = real_run(args, **options)
                        if '--format' in args:
                            rendered.append(json.loads(output)['services']['web']['environment'])
                        return output
                    if args[:3] == ['docker', 'image', 'inspect']:
                        return json.dumps([{'Config': {'Labels': {'org.opencontainers.image.revision': target}}}])
                    return ''

                args = SimpleNamespace(dir=str(directory), sha=None if rollback else B, rollback=A if rollback else None,
                                       bundle=None if rollback else str(directory), fixture=True, compose_file=[],
                                       env_file=[], health_timeout=1)
                with patch.object(deploy, 'run', run), patch.object(deploy, 'wait_health', return_value=True), \
                        patch.object(deploy, 'check_pricing', return_value=[]), \
                        patch.object(deploy, 'verify_bundle', lambda _path, sha, **_: releases[sha]), \
                        patch.object(deploy, 'import_bundle',
                                     lambda root, _path, sha, _fixture: (root / 'releases' / sha, releases[sha])):
                    deploy.local(args)
                # 目标版本与要停下的当前版本都按当前 .env 渲染
                self.assertEqual(len(rendered), 2)
                for environment in rendered:
                    self.assertEqual(environment['BOOTSTRAP_ADMIN_EMAILS'], 'new@example.invalid')
                    self.assertEqual(environment['ADMIN_STEP_UP_RESCUE'], '')
                # 其他公开设置照旧随记录回滚
                self.assertEqual(rendered[0]['APP_URL'] == old['APP_URL'], rollback)
                state = statefile.read_text()
                self.assertEqual(json.loads(state)['successful']['sha'], target)
                for key in deploy.CURRENT_ENV_ONLY:
                    self.assertNotIn(key, state)


if __name__ == '__main__':
    unittest.main()
