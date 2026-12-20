// Run with node --import tsx --test scripts/account-email.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { emailDeliverable } from '../src/account-email.ts';

const fail = code => Promise.reject(Object.assign(new Error(code), { code }));

// A fake resolver: mx maps a domain to records or an error code.
function fakeDns({ mx = {} }) {
  return {
    resolveMx: async domain => {
      const value = mx[domain] ?? 'ENOTFOUND';
      return typeof value === 'string' ? fail(value) : value;
    },
  };
}

test('rejects addresses that are not shaped like a mailbox', async () => {
  const dns = fakeDns({ mx: { 'example.com': [{ exchange: 'mx.example.com', priority: 10 }] } });
  for (const address of ['', 'nobody', '@example.com', 'a@', 'a@example', 'a@@example.com', 'a b@example.com',
    '.a@example.com', 'a.@example.com', 'a..b@example.com', 'a@exa_mple.com', 'a@-example.com', 'a@example.c0m',
    'a@example..com', 'x'.repeat(65) + '@example.com', 'a@' + 'x'.repeat(250) + '.com']) {
    assert.equal(await emailDeliverable(address, dns), false, address);
  }
});

test('accepts domains with MX records', async () => {
  const dns = fakeDns({ mx: { 'example.com': [{ exchange: 'mx.example.com', priority: 10 }] } });
  assert.equal(await emailDeliverable('first.last+tag@Example.com', dns), true);
});

test('rejects domains that do not exist, publish a null MX, or only have a website', async () => {
  // A parked domain like this one has A/AAAA records but no MX, and mail to it times out for days.
  const dns = fakeDns({ mx: { 'nomail.example': [{ exchange: '', priority: 0 }], 'parked.example': 'ENODATA' } });
  assert.equal(await emailDeliverable('a@gmial.example', dns), false);
  assert.equal(await emailDeliverable('a@nomail.example', dns), false);
  assert.equal(await emailDeliverable('a@parked.example', dns), false);
});

test('lets addresses through when DNS itself is failing', async () => {
  const dns = fakeDns({ mx: { 'slow.example': 'ETIMEOUT', 'broken.example': 'ESERVFAIL' } });
  assert.equal(await emailDeliverable('a@slow.example', dns), true);
  assert.equal(await emailDeliverable('a@broken.example', dns), true);
});
