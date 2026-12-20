// Run with node --import tsx --test scripts/account-email.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emailDeliverable } from '../src/account-email.ts';

const fail = code => Promise.reject(Object.assign(new Error(code), { code }));

// A fake resolver: mx/a/aaaa map a domain to records or an error code.
function fakeDns({ mx = {}, a = {}, aaaa = {} }) {
  const lookup = table => async domain => {
    const value = table[domain] ?? 'ENOTFOUND';
    return typeof value === 'string' ? fail(value) : value;
  };
  return { resolveMx: lookup(mx), resolve4: lookup(a), resolve6: lookup(aaaa) };
}

test('rejects addresses that are not shaped like a mailbox', async () => {
  const dns = fakeDns({ mx: { 'example.com': [{ exchange: 'mx.example.com', priority: 10 }] } });
  for (const address of ['', 'nobody', '@example.com', 'a@', 'a@example', 'a@@example.com', 'a b@example.com',
    '.a@example.com', 'a.@example.com', 'a..b@example.com', 'a@exa_mple.com', 'a@-example.com', 'a@example.c0m',
    'a@example..com', 'x'.repeat(65) + '@example.com', 'a@' + 'x'.repeat(250) + '.com']) {
    assert.equal(await emailDeliverable(address, dns), false, address);
  }
});

test('accepts domains with MX records, or A/AAAA records as a fallback', async () => {
  const dns = fakeDns({
    mx: { 'example.com': [{ exchange: 'mx.example.com', priority: 10 }], 'web.example': 'ENODATA', 'v6.example': 'ENODATA' },
    a: { 'web.example': ['192.0.2.1'], 'v6.example': 'ENODATA' },
    aaaa: { 'v6.example': ['2001:db8::1'] },
  });
  assert.equal(await emailDeliverable('first.last+tag@Example.com', dns), true);
  assert.equal(await emailDeliverable('a@web.example', dns), true);
  assert.equal(await emailDeliverable('a@v6.example', dns), true);
});

test('rejects domains that do not exist or publish a null MX', async () => {
  const dns = fakeDns({ mx: { 'nomail.example': [{ exchange: '', priority: 0 }], 'bare.example': 'ENODATA' }, a: { 'bare.example': 'ENODATA' }, aaaa: { 'bare.example': 'ENODATA' } });
  assert.equal(await emailDeliverable('a@gmial.example', dns), false);
  assert.equal(await emailDeliverable('a@nomail.example', dns), false);
  assert.equal(await emailDeliverable('a@bare.example', dns), false);
});

test('lets addresses through when DNS itself is failing', async () => {
  const dns = fakeDns({ mx: { 'slow.example': 'ETIMEOUT', 'half.example': 'ENODATA' }, a: { 'half.example': 'ESERVFAIL' }, aaaa: { 'half.example': 'ENODATA' } });
  assert.equal(await emailDeliverable('a@slow.example', dns), true);
  assert.equal(await emailDeliverable('a@half.example', dns), true);
});
