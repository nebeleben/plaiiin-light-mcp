import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { firstTarget, hasTarget, presentTargets } from './targets';

const root = resolve(__dirname, '..');
// Each public repo carries one packaging folder. The checks that are about the server, the build
// and the skills run against whichever is here; the Claude Code specifics are skipped without it.
const target = firstTarget(root);
const hasClaude = hasTarget(root, 'claudecode');
const plugin = join(root, target.dir);
// The npm package ships no skills/ folder (it offers the same text through MCP): check the source there.
const skillsDir = target.skills ? join(plugin, 'skills') : join(root, 'skills');
// Build once for the whole file: the tool checks below run against the bundle Claude Code would start.
beforeAll(() => { execFileSync(process.execPath, ['esbuild.mjs'], { cwd: root, stdio: 'ignore' }); }, 60_000);

const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

/** YAML frontmatter of a markdown file as flat `key: value` pairs (enough for these files). */
function frontmatter(path: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(path, 'utf8'));
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

describe('plugin packaging', () => {
  it('one version everywhere', () => {
    // The release refuses to publish unless the tag agrees with package.json and the target's manifest.
    const pkg = json(join(root, 'package.json'));
    expect(readFileSync(join(root, 'src/server.ts'), 'utf8')).toContain(`export const SERVER_VERSION = '${pkg.version}';`);
    expect(json(join(root, 'package-lock.json')).version).toBe(pkg.version);
    const manifests = presentTargets(root).map((t) => t.manifest);
    expect(manifests.length).toBeGreaterThan(0);
    for (const m of manifests) expect(json(join(root, m)).version, m).toBe(pkg.version);
    const serverJson = join(root, 'npm/server.json');   // the MCP Registry entry of the npm target
    if (existsSync(serverJson)) {
      expect(json(serverJson).version).toBe(pkg.version);
      expect(json(serverJson).packages[0].version).toBe(pkg.version);
    }
  });

  it.skipIf(!hasClaude)('plugin.json and marketplace.json agree on the plugin name', () => {
    const manifest = json(join(plugin, '.claude-plugin/plugin.json'));
    const market = json(join(root, '.claude-plugin/marketplace.json'));
    expect(manifest.name).toBe('plaiiin-lamps');
    expect(manifest.author).toEqual({ name: 'plaiiin' });
    expect(market.name).toBe('plaiiin-lamps');
    expect(market.owner).toEqual({ name: 'plaiiin' });
    expect(market.plugins).toHaveLength(1);
    expect(market.plugins[0]).toMatchObject({
      name: 'plaiiin-lamps', source: './plugin', license: 'Apache-2.0',
      homepage: 'https://github.com/nebeleben/plaiiin-light-claudecode',
    });
    expect(market.plugins[0].version).toBeUndefined();   // plugin.json is the only version source
  });

  it.skipIf(!hasClaude)('has an icon the Claude apps and the plugin directory accept', () => {
    // .claude-plugin/icon.png: a square PNG, 512–2048 px a side, under 2 MB (claude plugin validate, ICON_MISSING)
    const png = readFileSync(join(plugin, '.claude-plugin/icon.png'));
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
    expect(w).toBe(h);
    expect(w).toBeGreaterThanOrEqual(512);
    expect(w).toBeLessThanOrEqual(2048);
    expect(png.length).toBeLessThan(2 * 1024 * 1024);
  });

  it.skipIf(!hasClaude)('plugin.json carries what the plugin directory lists', () => {
    const m = json(join(plugin, '.claude-plugin/plugin.json'));
    expect(m.displayName).toBe('PlaiiinLight lamps');
    expect(m.repository).toBe('https://github.com/nebeleben/plaiiin-light-claudecode');
    for (const k of ['homepage', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl']) expect(m[k], k).toMatch(/^https:\/\//);
  });

  it.skipIf(!hasClaude)('the plugin README says what the server talks to, stores and is built from', () => {
    const readme = readFileSync(join(plugin, 'README.md'), 'utf8');
    for (const s of ['plain HTTP and WebSocket', 'api.github.com', 'no telemetry', 'plaiiin-lamp-mcp', '~/.plaiiin/lamps',
      'not minified', 'THIRD-PARTY-NOTICES.txt', 'Claude Code and Cowork']) expect(readme, s).toContain(s);
  });

  it.skipIf(!hasClaude)('.mcp.json starts the bundled server', () => {
    const mcp = json(join(plugin, '.mcp.json'));
    expect(mcp.mcpServers.lamps).toEqual({ command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/index.js'] });
  });

  // A plugin folder is not a package; the npm target of course has a package.json (see packagingNpm.test.ts).
  it.skipIf(target.name === 'npm')('ships no package.json or node_modules at the plugin root', () => {
    expect(existsSync(join(plugin, 'package.json'))).toBe(false);
    expect(existsSync(join(plugin, 'node_modules'))).toBe(false);
  });

  it('every skill has a description; the expected skills exist', () => {
    const skills = readdirSync(join(skillsDir));
    expect(skills.sort()).toEqual(['compose-effect', 'draw-image', 'fleet-ota', 'lamp-access', 'plays', 'scenes']);
    for (const s of skills) {
      const fm = frontmatter(join(skillsDir, s, 'SKILL.md'));
      expect(fm.description, s).toBeTruthy();
      expect(fm.description!.length, s).toBeGreaterThan(40);
    }
  });

  it('skills come from the shared source and are worded for any assistant', () => {
    const names = readdirSync(join(root, 'skills'));
    expect(readdirSync(skillsDir).sort()).toEqual([...names].sort());
    for (const s of names) {
      const src = readFileSync(join(root, 'skills', s, 'SKILL.md'), 'utf8');
      expect(readFileSync(join(skillsDir, s, 'SKILL.md'), 'utf8')).toBe(src);
      // "Claude" may only appear inside a quotation of the app's own UI text
      expect(src.replace(/"[^"\n]*"/g, '').replace(/“[^”\n]*”/g, ''), s).not.toMatch(/\bClaude\b/);
    }
  });

  it.skipIf(!hasClaude)('commands have descriptions; compose takes arguments', () => {
    const lamps = frontmatter(join(plugin, 'commands/lamps.md'));
    const compose = frontmatter(join(plugin, 'commands/compose.md'));
    expect(lamps.description).toBeTruthy();
    expect(compose.description).toBeTruthy();
    expect(compose['argument-hint']).toBe('<idea> [lamp]');
    expect(readFileSync(join(plugin, 'commands/compose.md'), 'utf8')).toContain('$ARGUMENTS');
  });

  it('skills mention only tools the server has', async () => {
    const names = new Set(await toolNames());
    for (const s of readdirSync(join(skillsDir))) {
      const text = readFileSync(join(skillsDir, s, 'SKILL.md'), 'utf8');
      const used = [...text.matchAll(/`((?:lamps?|effects?|image|images|scenes?|swarms|stream|streams|firmware|library)_[a-z_]+)`/g)].map((m) => m[1]!);
      for (const t of used) expect(names.has(t), `${s} mentions ${t}`).toBe(true);
    }
    for (const c of hasClaude ? ['lamps.md', 'compose.md'] : []) {
      const text = readFileSync(join(plugin, 'commands', c), 'utf8');
      const used = [...text.matchAll(/`((?:lamps?|effects?|swarms)_[a-z_]+)`/g)].map((m) => m[1]!);
      for (const t of used) expect(names.has(t), `${c} mentions ${t}`).toBe(true);
    }
  }, 60_000);
});

let cached: Awaited<ReturnType<Client['listTools']>>['tools'] | undefined;
async function listTools() {
  if (cached) return cached;
  const dir = mkdtempSync(join(tmpdir(), 'lamp-mcp-pkg-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(plugin, 'dist/index.js')],
    env: { ...process.env, PLAIIIN_LAMPS_DIR: dir } as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'packaging-test', version: '0.0.0' });
  try {
    await client.connect(transport);
    cached = (await client.listTools()).tools;
    return cached;
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const toolNames = async () => (await listTools()).map((t) => t.name);

describe('built plugin server', () => {
  it('ships third-party notices for every bundled package', () => {
    const text = readFileSync(join(plugin, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
    for (const dep of ['@modelcontextprotocol/sdk', 'bonjour-service', 'jpeg-js', 'jsqr', 'omggif', 'pngjs', 'ws', 'zod'])
      expect(text, dep).toContain(`\n${dep}@`);
    expect(text).not.toMatch(/node_modules\/|\/Users\/|\/home\//);   // no build-machine paths
  });

  it('every bundled package comes with its licence text', () => {
    const text = readFileSync(join(plugin, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
    expect(text).not.toContain('ships no licence file');
    // omggif has no LICENSE file: its MIT notice lives in the header of its main file
    const omggif = text.slice(text.indexOf('\nomggif@'));
    expect(omggif.slice(0, 1500)).toContain('Permission is hereby granted, free of charge');
    expect(omggif.slice(0, 1500)).toContain('Dean McNamee');
  });

  it('the licence file names this project', () => {
    const text = readFileSync(join(root, 'LICENSE'), 'utf8');
    expect(text).toContain('Copyright 2026 plaiiin.com — plaiiin-lamps');
    expect(text).not.toContain('node-red');
  });

  it('build is deterministic', () => {
    const files = ['dist/index.js', 'dist/preview-worker.mjs', 'THIRD-PARTY-NOTICES.txt'];
    const read = () => files.map((f) => readFileSync(join(plugin, f)));
    const first = read();
    execFileSync(process.execPath, ['esbuild.mjs'], { cwd: root, stdio: 'ignore' });
    read().forEach((b, i) => expect(b.equals(first[i]!), files[i]).toBe(true));
  }, 60_000);

  it('refuses to start under a malformed profile', () => {
    const r = spawnSync(process.execPath, [join(plugin, 'dist/index.js')], {
      env: { ...process.env, PLAIIIN_LAMPS_PROFILE: '../elsewhere', PLAIIIN_LAMPS_DIR: mkdtempSync(join(tmpdir(), 'pl-')) },
      input: '', encoding: 'utf8', timeout: 20_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toMatch(/^plaiiin-lamps: PLAIIIN_LAMPS_PROFILE must be/);
    expect(r.stdout).toBe('');
  });

  it('the installed bundle starts as an ES module on every supported Node', () => {
    // Installed, dist/ has no package.json above it. Node before 20.19 / 22.7 then reads index.js as
    // CommonJS and dies on its first import; --no-experimental-detect-module reproduces that here.
    expect(JSON.parse(readFileSync(join(plugin, 'dist/package.json'), 'utf8'))).toEqual({ type: 'module' });
    const alone = mkdtempSync(join(tmpdir(), 'installed-'));
    cpSync(join(plugin, 'dist'), join(alone, 'dist'), { recursive: true });
    const r = spawnSync(process.execPath, ['--no-experimental-detect-module', join(alone, 'dist/index.js')], {
      env: { ...process.env, PLAIIIN_LAMPS_PROFILE: '../elsewhere' }, input: '', encoding: 'utf8', timeout: 20_000,
    });
    expect(r.stderr).toMatch(/^plaiiin-lamps: PLAIIIN_LAMPS_PROFILE must be/);   // it ran; it did not fail to parse
    expect(r.status).toBe(1);
  });

  it('bundles the server and the preview worker', () => {
    expect(existsSync(join(plugin, 'dist/index.js'))).toBe(true);
    expect(existsSync(join(plugin, 'dist/preview-worker.mjs'))).toBe(true);
  });

  it('tool schemas use only what every MCP host accepts', async () => {
    // The ChatGPT/Codex host silently drops a tool whose input schema has tuple-style arrays
    // (`items` as a list, or `prefixItems`): 0.2.0 lost lamp_color, image_draw and scene_put that way.
    const tupleIn = (n: unknown): boolean => {
      if (Array.isArray(n)) return n.some(tupleIn);
      if (n === null || typeof n !== 'object') return false;
      const o = n as Record<string, unknown>;
      return Array.isArray(o.items) || 'prefixItems' in o || Object.values(o).some(tupleIn);
    };
    const offenders = (await listTools()).filter((t) => tupleIn(t.inputSchema)).map((t) => t.name);
    expect(offenders).toEqual([]);
  });

  it('lists the tools, each with a description and annotations', async () => {
    const tools = await listTools();
    expect(tools.length).toBeGreaterThanOrEqual(30);
    const names = tools.map((t) => t.name);
    for (const t of ['lamps_list', 'effect_preview', 'firmware_update']) expect(names).toContain(t);
    for (const t of tools) {
      expect(t.description, t.name).toBeTruthy();
      expect(t.annotations, t.name).toBeDefined();
      expect(typeof t.annotations!.readOnlyHint, t.name).toBe('boolean');
      expect(typeof t.annotations!.destructiveHint, t.name).toBe('boolean');
    }
  }, 30_000);
});
