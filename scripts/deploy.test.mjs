// Run with node --test scripts/deploy.test.mjs.
// Runs scripts/deploy.sh in a scratch home, with stand-ins for the service, the network and the slow builds.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

// The script names this Node because it is the one the service uses.
const skip = process.platform !== 'linux' || !existsSync('/usr/local/bin/node') ? 'needs /usr/local/bin/node' : false;

function host(t) {
  const home = mkdtempSync(join(tmpdir(), 'webgfa-deploy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'webgfa'), bin = join(home, 'bin'), base = join(home, '.local/share/webgfa');
  const file = (name, body, mode) => {
    mkdirSync(join(name, '..'), { recursive: true });
    writeFileSync(name, body);
    if (mode) chmodSync(name, mode);
  };
  mkdirSync(join(root, 'scripts'), { recursive: true });
  for (const name of ['deploy.sh', 'release-check.mjs']) copyFileSync(resolve(import.meta.dirname, name), join(root, 'scripts', name));
  for (const [name, body] of Object.entries({
    '.gitignore': 'node_modules\n.webgfa-chat\n.game-cache\nconfig.json\n/data/webgfa.db\n/data/chat\n', 'package.json': '{"type":"module"}',
    'tsconfig.json': '{}', 'pnpm-lock.yaml': '', 'default-config.json': '{"ports":{"main":1}}', 'src/server.ts': '', 'data/keep.json': '{}',
    'deploy/systemd/release.conf': '[Service]\n',
    // Builds what Next would, and waits while the test holds it.
    'chat/build.mjs': `import fs from 'node:fs';
      for (const dir of ['.next/cache', 'upstream']) fs.mkdirSync('.webgfa-chat/' + dir, { recursive: true });
      fs.writeFileSync('.webgfa-chat/.next/BUILD_ID', 'x');
      fs.writeFileSync('.webgfa-chat/.next/cache/pack', 'x');
      fs.writeFileSync(process.env.HOME + '/building', '');
      while (fs.existsSync(process.env.HOME + '/hold')) await new Promise(done => setTimeout(done, 20));`,
    // Not in Git: what the checkout keeps between deploys.
    'config.json': '{"ports":{"main":1}}', 'data/webgfa.db': 'x', 'data/chat/keep': '', '.webgfa-chat/upstream/HEAD': 'mirror',
    'node_modules/better-sqlite3/index.js': 'module.exports = class { close() {} }', 'node_modules/better-sqlite3/package.json': '{}',
  })) file(join(root, name), body);
  file(join(root, 'node_modules/.bin/tsc'), '#!/bin/sh\nmkdir -p dist && echo "built" > dist/server.js\n', 0o755);
  file(join(bin, 'pnpm'), '#!/bin/sh\n', 0o755);
  file(join(bin, 'systemctl'), '#!/bin/sh\ncase "$*" in *show*) echo PORT=1;; esac\n', 0o755);
  file(join(bin, 'curl'), `#!/bin/sh\ncase "$*" in *api/version*) cat "${base}/current/dist/revision";; *) echo '{"base":true}';; esac\n`, 0o755);
  file(join(bin, 'systemd-run'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${home}/transient"\n`, 0o755);
  // Lets a test say which cgroup the script is in.
  file(join(bin, 'grep'), `#!/bin/bash\nif [[ "\${@: -1}" == /proc/self/cgroup ]]; then exec /usr/bin/env -u PATH /bin/grep "\${@:1:$#-1}" "${home}/cgroup"; fi\nexec /bin/grep "$@"\n`, 0o755);
  writeFileSync(join(home, 'cgroup'), '0::/user.slice/user-1000.slice/session-1.scope\n');

  const env = { ...process.env, HOME: home, PATH: bin + ':' + process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
  const push = () => {
    git('add', '.');
    git('commit', '-q', '--allow-empty', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const deploy = () => {
    const child = spawn('bash', [join(root, 'scripts/deploy.sh')], { env });
    const run = { output: '' };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { run.output += chunk; });
    run.done = new Promise(done => child.on('close', status => { run.status = status; done(status); }));
    return run;
  };
  const until = async (check, what) => {
    for (const end = Date.now() + 30_000; !check();) {
      assert.ok(Date.now() < end, 'timed out: ' + what);
      await new Promise(done => setTimeout(done, 20));
    }
  };
  return { home, root, base, push, deploy, until, live: () => readFileSync(join(base, 'current/dist/revision'), 'utf8').trim() };
}

test('a deploy goes live without the files only the build needs', { skip, timeout: 120_000 }, async t => {
  const { root, base, push, deploy, live } = host(t);
  const sha = push();
  const run = deploy();
  assert.equal(await run.done, 0, run.output);
  assert.equal(live(), sha);
  const release = readlinkSync(join(base, 'current'));
  assert.deepEqual(readdirSync(join(release, '.webgfa-chat')), ['.next']);
  assert.deepEqual(readdirSync(join(release, '.webgfa-chat/.next')), ['BUILD_ID']);
  assert.equal(readFileSync(join(root, '.webgfa-chat/upstream/HEAD'), 'utf8'), 'mirror', 'the next build still has its mirror');
  // Deploying the same commit again by hand still makes a new release.
  assert.equal(await deploy().done, 0);
  assert.notEqual(readlinkSync(join(base, 'current')), release);
});

test('pushes during a deploy end with the newest commit live', { skip, timeout: 120_000 }, async t => {
  const { home, base, push, deploy, until, live } = host(t);
  push();
  writeFileSync(join(home, 'hold'), '');
  const first = deploy();
  await until(() => existsSync(join(home, 'building')) || first.status !== undefined, 'first build');
  const newest = push();
  const later = [deploy(), deploy()];
  await until(() => later.every(run => run.output || run.status !== undefined), 'later deploys');
  rmSync(join(home, 'hold'));
  assert.equal(await first.done, 1, 'the commit it built is no longer the newest');
  assert.deepEqual(await Promise.all(later.map(run => run.done)), [0, 0], later.map(run => run.output).join('\n'));
  assert.equal(live(), newest);
  assert.equal(readdirSync(join(base, 'releases')).length, 2, 'the second waiting deploy had nothing left to do');
});

test('a deploy that waited uses the deploy script of the commit it takes', { skip, timeout: 120_000 }, async t => {
  const { home, root, push, deploy, until, live } = host(t);
  push();
  writeFileSync(join(home, 'hold'), '');
  const first = deploy();
  await until(() => existsSync(join(home, 'building')) || first.status !== undefined, 'first build');
  const second = deploy();
  await until(() => second.output || second.status !== undefined, 'second deploy');
  // Git puts a new file in place, so a running deploy keeps the old one.
  const script = join(root, 'scripts/deploy.sh');
  const body = readFileSync(script, 'utf8').replace('\npnpm install', '\ntouch "$HOME/new-step"\npnpm install');
  rmSync(script);
  writeFileSync(script, body);
  const newest = push();
  // The lock is still held after the restart, so this one has to wait as well.
  const third = deploy();
  await until(() => third.output || third.status !== undefined, 'third deploy');
  rmSync(join(home, 'hold'));
  assert.equal(await first.done, 1);
  assert.deepEqual([await second.done, await third.done], [0, 0], second.output + third.output);
  assert.equal(live(), newest);
  assert.ok(existsSync(join(home, 'new-step')), 'the new step ran');
  assert.equal([second, third].filter(run => /already put/.test(run.output)).length, 1, 'only one of them built');
});

test('a deploy started by the server continues outside the service it restarts', { skip, timeout: 120_000 }, async t => {
  const { home, root, base, push, deploy } = host(t);
  push();
  const service = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/';
  writeFileSync(join(home, 'cgroup'), service + 'webgfa.service\n');
  const moved = deploy();
  assert.equal(await moved.done, 0, moved.output);
  const args = readFileSync(join(home, 'transient'), 'utf8').trim().split('\n');
  assert.ok(args.includes('--user') && args.includes('--working-directory=' + root) && args.some(arg => /^--unit=webgfa-deploy-\d+$/.test(arg)), args.join(' '));
  assert.deepEqual(args.slice(-2), ['bash', 'scripts/deploy.sh']);
  assert.ok(!existsSync(base), 'the copy inside the service touched nothing');

  // Its own unit and the backup's are not the service. An uncommitted file ends these runs early.
  rmSync(join(home, 'transient'));
  writeFileSync(join(root, 'uncommitted'), '');
  for (const unit of ['webgfa-deploy-12.service', 'webgfa-backup.service', 'run-webgfa.service.scope']) {
    writeFileSync(join(home, 'cgroup'), service + unit + '\n');
    const run = deploy();
    assert.equal(await run.done, 1);
    assert.match(run.output, /Commit or set aside/);
    assert.ok(!existsSync(join(home, 'transient')), unit);
  }
});
