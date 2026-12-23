import assert from 'node:assert/strict';
import test from 'node:test';
import { isPublicIp, SsrfBlockedError } from '../security/ipGuard.ts';
import {
  FetchAbortedError,
  fetchWithSsrfGuard,
  resolveAndValidateAllDns,
  resolveAndValidateDns,
} from '../security/ssrfFetcher.ts';
import { InvalidTargetUrlError, validateTargetUrl } from '../security/urlValidator.ts';

const DEFAULT_PORTS = new Set([80, 443]);

test('ipGuard blocks loopback, private, link-local, metadata, and mapped IPv6 addresses', () => {
  const blocked = [
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd12:3456:789a::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '64:ff9b::10.0.0.1',
    '2002:7f00:0001::',
  ];

  for (const ip of blocked) {
    assert.equal(isPublicIp(ip), false, `Expected ${ip} to be blocked`);
  }

  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111'];
  for (const ip of allowed) {
    assert.equal(isPublicIp(ip), true, `Expected ${ip} to be allowed`);
  }
});

test('urlValidator rejects dangerous schemes, credentials, disallowed ports, and internal hostnames', () => {
  const invalidUrls = [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'data:text/html,<script>alert(1)</script>',
    'https://user:pass@example.com/',
    'https://example.com:22/',
    'http://example.com:3306/',
  ];
  for (const url of invalidUrls) {
    assert.throws(() => validateTargetUrl(url, DEFAULT_PORTS), InvalidTargetUrlError);
  }

  const ssrfUrls = [
    'http://localhost:80/',
    'http://sub.localhost/',
    'http://metadata.google.internal/',
    'http://service.internal/',
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://2130706433/', // Decimal 127.0.0.1 normalized by URL parser
    'http://redis/',
  ];
  for (const url of ssrfUrls) {
    assert.throws(() => validateTargetUrl(url, DEFAULT_PORTS), SsrfBlockedError);
  }

  const valid = validateTargetUrl('https://example.com/path?a=1', DEFAULT_PORTS);
  assert.equal(valid.toString(), 'https://example.com/path?a=1');
});

test('resolveAndValidateDns blocks split-record DNS rebinding answers', async () => {
  await assert.rejects(
    () =>
      resolveAndValidateDns('rebind.example.com', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    SsrfBlockedError
  );

  const pinned = await resolveAndValidateDns('safe.example.com', async () => [
    { address: '93.184.216.34', family: 4 },
  ]);
  assert.deepEqual(pinned, { address: '93.184.216.34', family: 4 });
});

test('fetchWithSsrfGuard blocks private IP targets before making any connection', async () => {
  await assert.rejects(
    () =>
      fetchWithSsrfGuard('http://169.254.169.254/latest/meta-data/', {
        timeoutMs: 2000,
        maxBytes: 1024,
        maxRedirects: 2,
        allowedPorts: DEFAULT_PORTS,
      }),
    SsrfBlockedError
  );
});

test('resolveAndValidateAllDns orders IPv4 before IPv6, deduplicates, and rejects split private records', async () => {
  const ordered = await resolveAndValidateAllDns('cdn.example.com', async () => [
    { address: '2606:4700:4700::1111', family: 6 },
    { address: '1.1.1.1', family: 4 },
    { address: '1.1.1.1', family: 4 },
    { address: '8.8.8.8', family: 4 },
  ]);
  assert.deepEqual(ordered, [
    { address: '1.1.1.1', family: 4 },
    { address: '8.8.8.8', family: 4 },
    { address: '2606:4700:4700::1111', family: 6 },
  ]);

  await assert.rejects(
    () =>
      resolveAndValidateAllDns('split.example.com', async () => [
        { address: '1.1.1.1', family: 4 },
        { address: '::1', family: 6 },
      ]),
    SsrfBlockedError
  );
});

test('fetchWithSsrfGuard immediately rejects with FetchAbortedError when signal is aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      fetchWithSsrfGuard('https://example.com/', {
        timeoutMs: 2000,
        maxBytes: 1024,
        maxRedirects: 2,
        allowedPorts: DEFAULT_PORTS,
        signal: ac.signal,
        dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    FetchAbortedError
  );
});
