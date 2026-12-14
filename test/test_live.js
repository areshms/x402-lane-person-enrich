#!/usr/bin/env node
/**
 * Live test for person enrichment sources.
 * Tests each FREE public data source independently, then reports precision.
 *
 * Usage: node test/test_live.js
 *
 * Output: JSON report with per-source results and precision score.
 */

const https = require('https');
const http = require('http');

function fetchJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const opts = {
      headers: {
        'User-Agent': 'person-enrich-test/1.0',
        'Accept': 'application/json',
        ...headers,
      },
    };
    mod.get(url, opts, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          body: data.length < 2000 ? data : data.slice(0, 1500) + '\n... TRUNCATED',
          parsed: (() => { try { return JSON.parse(data); } catch { return null; } })(),
          headers: res.headers,
        });
      });
    }).on('error', e => resolve({ status: 0, ok: false, error: e.message, body: '', parsed: null }));
  });
}

function assessPrecision(result, queryTarget) {
  if (!result || !result.parsed) return { precision: 0, issues: ['No valid JSON response'] };
  const p = result.parsed;
  if (p.total_count === 0) return { precision: 0, issues: ['Zero results'] };
  if (p.items && p.items.length > 0) {
    // Check if any result plausibly matches the target
    const matched = p.items.filter(i => {
      const login = (i.login || '').toLowerCase();
      return queryTarget.some(t => login.includes(t.toLowerCase()));
    });
    return {
      precision: Math.round((matched.length / p.items.length) * 100),
      total: p.total_count,
      returned: p.items.length,
      matched: matched.length,
      top_results: p.items.slice(0, 3).map(i => i.login),
    };
  }
  if (p.objects && p.objects.length > 0) {
    return {
      precision: 50, // npm results by text search are approximate
      total: p.total_count,
      returned: p.objects.length,
      packages: p.objects.slice(0, 3).map(o => o.package.name),
    };
  }
  return { precision: 0, issues: ['Unexpected response shape'] };
}

async function run() {
  const results = {};
  const startTime = Date.now();

  // ---- TEST 1: GitHub profile lookup (specific known user) ----
  console.log('\n=== TEST 1: GitHub profile (torvalds) ===');
  const ghProfile = await fetchJson('https://api.github.com/users/torvalds');
  results.github_profile = { status: ghProfile.status, ok: ghProfile.ok };
  if (ghProfile.ok && ghProfile.parsed) {
    results.github_profile.data = {
      login: ghProfile.parsed.login,
      name: ghProfile.parsed.name,
      followers: ghProfile.parsed.followers,
      public_repos: ghProfile.parsed.public_repos,
      location: ghProfile.parsed.location,
      blog: ghProfile.parsed.blog,
      twitter: ghProfile.parsed.twitter_username,
      company: ghProfile.parsed.company,
    };
  } else {
    results.github_profile.error = ghProfile.body.slice(0, 200) || ghProfile.error;
  }

  // ---- TEST 2: GitHub user repos ----
  console.log('=== TEST 2: GitHub repos (torvalds) ===');
  const ghRepos = await fetchJson('https://api.github.com/users/torvalds/repos?per_page=5&sort=updated');
  results.github_repos = { status: ghRepos.status, ok: ghRepos.ok };
  if (ghRepos.ok && Array.isArray(ghRepos.parsed)) {
    results.github_repos.data = ghRepos.parsed.map(r => ({
      name: r.name, stars: r.stargazers_count, language: r.language,
      description: (r.description || '').slice(0, 100),
    }));
  } else {
    results.github_repos.error = ghRepos.body.slice(0, 200);
  }

  // ---- TEST 3: GitHub search by name (broad) ----
  // Using simple name text search (hits login, fullname, email fields)
  console.log('=== TEST 3: GitHub search by name (Sindre Sorhus) ===');
  const ghSearch1 = await fetchJson('https://api.github.com/search/users?q=sindre+sorhus&per_page=5&sort=followers');
  results.github_search_name = assessPrecision(ghSearch1, ['sindre', 'sorhus']);
  results.github_search_name.status = ghSearch1.status;

  // ---- TEST 4: GitHub search by name (Torvalds) ---
  console.log('=== TEST 4: GitHub search by name (Torvalds) ===');
  const ghSearch2 = await fetchJson('https://api.github.com/search/users?q=torvalds&per_page=5');
  results.github_search_torvalds = assessPrecision(ghSearch2, ['torvalds']);
  results.github_search_torvalds.status = ghSearch2.status;

  // ---- TEST 5: npm search by maintainer ----
  console.log('=== TEST 5: npm search (sindresorhus) ===');
  const npm1 = await fetchJson('https://registry.npmjs.org/-/v1/search?text=sindre+sorhus&size=5', { 'Accept': 'application/json' });
  results.npm_search = { status: npm1.status, ok: npm1.ok };
  if (npm1.parsed && npm1.parsed.objects) {
    results.npm_search.data = { total: npm1.parsed.total, objects: npm1.parsed.objects.length, packages: npm1.parsed.objects.slice(0, 3).map(o => ({ name: o.package.name, publisher: o.package.publisher ? o.package.publisher.username : '?' })) };
  }

  // ---- TEST 6: npm search by author field ----
  console.log('=== TEST 6: npm author search (sindresorhus) ===');
  const npm2 = await fetchJson('https://registry.npmjs.org/-/v1/search?text=author:sindresorhus&size=5', { 'Accept': 'application/json' });
  results.npm_author_search = { status: npm2.status, ok: npm2.ok };
  if (npm2.parsed && npm2.parsed.objects) {
    results.npm_author_search.data = { total: npm2.parsed.total, objects: npm2.parsed.objects.length, packages: npm2.parsed.objects.slice(0, 3).map(o => o.package.name) };
  }

  // ---- TEST 7: GitHub commit search by email ----
  console.log('=== TEST 7: GitHub commits by email (torvalds@kernel.org) ===');
  const ghCommits = await fetchJson('https://api.github.com/search/commits?q=author-email:torvalds@kernel.org&per_page=3');
  results.github_commits_by_email = { status: ghCommits.status, ok: ghCommits.ok };
  if (ghCommits.parsed) {
    results.github_commits_by_email.data = { total_count: ghCommits.parsed.total_count, items: (ghCommits.parsed.items || []).slice(0, 2).map(i => ({ repo: i.repository ? i.repository.full_name : '?', author: i.author ? i.author.login : '?' })) };
  }

  // ---- TEST 8: npm by email search ----
  console.log('=== TEST 8: npm by email ===');
  const npmEmail = await fetchJson('https://registry.npmjs.org/-/v1/search?text=email:torvalds@kernel.org&size=3', { 'Accept': 'application/json' });
  results.npm_email_search = { status: npmEmail.status, ok: npmEmail.ok };
  if (npmEmail.parsed && npmEmail.parsed.objects) {
    results.npm_email_search.data = { total: npmEmail.parsed.total, objects: npmEmail.parsed.objects.length, packages: npmEmail.parsed.objects.map(o => o.package.name) };
  }

  // ---- SUMMARY ----
  const elapsed = Math.round((Date.now() - startTime) / 1000);
  const working = Object.entries(results).filter(([_, v]) => v.ok || (v.precision !== undefined && v.precision > 0));

  console.log('\n========================================');
  console.log('LIVE TEST REPORT');
  console.log(`Elapsed: ${elapsed}s`);
  console.log(`Total tests: ${Object.keys(results).length}`);
  console.log(`Working sources: ${working.length}`);
  console.log('========================================\n');

  console.log(JSON.stringify(results, null, 2));

  // Precision calculation
  const precisionValues = [results.github_search_name, results.github_search_torvalds]
    .filter(r => r.precision !== undefined)
    .map(r => r.precision);
  const avgPrecision = precisionValues.length > 0
    ? Math.round(precisionValues.reduce((a, b) => a + b, 0) / precisionValues.length)
    : 0;

  console.log('\n========================================');
  console.log(`AVERAGE SEARCH PRECISION: ${avgPrecision}%`);
  console.log(`SOURCES: github-profile, github-repos, github-search, npm-search, npm-author, github-commits, npm-email`);
  console.log(`BOTTLENECKS: GitHub unauthenticated rate limit (60/hr), npm rate limit (moderate), OpenCorporates (requires token)`);
  console.log('========================================');
}

run().catch(e => {
  console.error('FATAL:', e);
  process.exit(1);
});