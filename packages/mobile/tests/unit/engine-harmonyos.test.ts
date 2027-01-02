import { writeFileSync } from 'node:fs';
import { formatPinnedRef } from 'agent-device';
import { launch } from '@e2e-dev/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateApp } from '../../src/app.ts';
import { DevicePool } from '../../src/pool.ts';
import { createFakeClient } from '../helpers/fake-client.ts';
import { mobile } from '../../src/engine.ts';
import { encodePng } from '../helpers/png.ts';
import { harness, HOST_TAG, operation, stepFactory, UNREAD_SCREEN } from '../helpers/harness.ts';

afterEach(() => vi.unstubAllEnvs());

describe('local HarmonyOS target', () => {
  const phone = { id: 'HDC-A', name: 'Mate', platform: 'harmonyos', kind: 'device', target: 'mobile', booted: true };
  const other = { ...phone, id: 'HDC-B' };

  it('rejects a device provider before an untyped caller can select a local phone', () => {
    const provider = { name: 'hosted', acquire: vi.fn(), release: vi.fn() };
    // @ts-expect-error HarmonyOS accepts only a local phone, including for JavaScript callers.
    expect(() => mobile({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: provider })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('only attaches to a HarmonyOS session on a physical phone', async () => {
    vi.stubEnv('AGENT_DEVICE_SESSION', 'mine');
    const h = harness({ platform: 'harmonyos' });
    for (const device of [{ ...phone, kind: 'emulator' }, { ...phone, target: 'tv' }]) {
      h.fake.respond('sessions.list', () => [{ name: 'mine', device }]);
      await expect(h.prepare()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    h.fake.respond('sessions.list', () => [{ name: 'mine', device: phone }]);
    expect((await h.prepare()).resources?.[0]?.binding).toMatchObject({ attached: true, deviceId: phone.id });
  });

  it('exposes only supported local phone operations', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    await h.start();
    const handle = await h.open();
    expect(handle.actions?.kinds).toEqual(['tap', 'fill', 'swipe', 'scrollTo', 'scrollIntoView']);
    expect(handle.pointerActions?.kinds).toEqual(['tap', 'swipeTo']);
    expect(handle.keyboard?.dismiss).toBeUndefined();
    expect(handle.reset).toBeUndefined();
    expect(handle.navigate).toBeUndefined();
    expect(Object.keys(handle.artifacts!)).toEqual(['screenshot']);
    const extension = handle.extend!(stepFactory(), UNREAD_SCREEN);
    for (const call of [() => extension.context.setAirplaneMode(true), () => extension.context.setLocale('zh-CN'), () => extension.app.install(), () => extension.app.uninstall()]) {
      await expect(call()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(validateApp({ bundleId: 'com.example.counter' }, 'harmonyos')).toMatchObject({ bundleId: 'com.example.counter' });
    for (const app of [{}, { appPath: 'signed.hap' }, { bundleId: 'counter', appPath: 'signed.hap' }, { bundleId: 'counter', permissions: 'all' }]) {
      expect(() => validateApp(app as { bundleId: string }, 'harmonyos')).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    }
    // @ts-expect-error JavaScript callers can still supply an invalid pool.
    expect(() => mobile({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: ['a', 'b'] })).toThrow(/one local phone/);
  });

  it('rejects per-call launch options before sending commands to a HarmonyOS phone', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id, bundleId: 'com.example.counter' });
    h.fake.respond('devices.list', () => [phone]);
    const context = await launch(h.engine);
    try {
      const unsupported = { code: 'UNSUPPORTED_CAPABILITY' };
      await expect(context.app.open({ launchArguments: ['--fresh'] })).rejects.toMatchObject(unsupported);
      await expect(context.app.open({ permissions: { camera: 'grant' } })).rejects.toMatchObject(unsupported);
      expect(h.fake.methods()).not.toContain('apps.open');
      await context.app.open();
      await expect(context.app.open({ permissions: 'all' })).rejects.toMatchObject(unsupported);
      await expect(context.app.open({ restart: true, launchArguments: ['--fresh'] })).rejects.toMatchObject(unsupported);
      expect(h.fake.methods().filter((method) => method === 'apps.open')).toHaveLength(1);
      expect(h.fake.methods()).not.toContain('settings.update');
    } finally {
      await context.dispose();
    }
  });

  it('fills ArkUI fields, types, scrolls and goes back through the public screen', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id, bundleId: 'com.example.counter', transition: 0 });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({
      refsGeneration: 7,
      nodes: [
        { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 600, height: 1000 } },
        { index: 1, parentIndex: 0, type: 'Scroll', rect: { x: 0, y: 300, width: 600, height: 400 } },
        { index: 2, parentIndex: 1, ref: 'e3', type: 'TextInput', identifier: 'name', focused: true, rect: { x: 20, y: 340, width: 300, height: 60 } },
      ],
    }));
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    await screen.getByTestId('name').fill('Ada');
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: formatPinnedRef('e3', 7), text: 'Ada' });
    await screen.keyboard.type(' Lovelace');
    expect(h.fake.lastArgs('interactions.type')).toEqual({ text: ' Lovelace' });
    await screen.swipe({ direction: 'down', distance: 0.5 });
    expect(h.fake.lastArgs('interactions.pan')).toMatchObject({ dx: 0, dy: -200 });
    await screen.scrollTo('top');
    expect(h.fake.methods()).toContain('interactions.swipe');
    await screen.back();
    expect(h.fake.methods()).toContain('command.back');
  });

  it('reports unsupported keyboard methods through the public screen', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id, bundleId: 'com.example.counter' });
    h.fake.respond('devices.list', () => [phone]);
    const context = await launch(h.engine);
    try {
      await context.app.open();
      await expect(context.screen.keyboard.dismiss()).rejects.toMatchObject({ name: 'E2EError', code: 'UNSUPPORTED_CAPABILITY' });
      await expect(context.screen.keyboard.isShown()).rejects.toMatchObject({ name: 'E2EError', code: 'UNSUPPORTED_CAPABILITY' });
      await expect(context.screen.keyboard.press('Backspace')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      await expect(context.screen.keyboard.press('Enter')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(h.fake.methods()).not.toContain('command.keyboard');
      expect(h.fake.methods()).not.toContain('interactions.type');
    } finally {
      await context.dispose();
    }
  });

  it.each([
    { selection: undefined, inventory: [phone] },
    { selection: 'Mate', inventory: [phone] },
    { selection: 'HDC-A', inventory: [other, phone] },
  ])('resolves $selection to the HDC serial before warm-up and retains it for the worker', async ({ selection, inventory }) => {
    const h = harness({ platform: 'harmonyos', device: selection, bundleId: 'com.example.counter' });
    h.fake.respond('devices.list', () => inventory);
    const prepared = await h.prepare({ demand: 3 });
    expect(prepared.resources).toHaveLength(1);
    expect(h.fake.methods()).not.toContain('apps.open');
    await h.start({ resource: prepared.resources![0]! });
    await h.open();
    expect(h.fake.methods()).not.toContain('apps.open');
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ platform: 'harmonyos', serial: 'HDC-A', app: 'com.example.counter', relaunch: true, snapshot: false });
    expect(h.surface.selection()).toEqual({ platform: 'harmonyos', serial: 'HDC-A' });
    expect(h.fake.methods()).not.toContain('devices.boot');
  });

  it('fails when the prepared phone disconnects even if another phone has its serial as a name', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    const prepared = await h.prepare({ demand: 3 });
    h.fake.respond('devices.list', () => [{ ...other, name: phone.id }]);
    await expect(h.start({ resource: prepared.resources![0]! })).rejects.toThrow(/No connected HarmonyOS phone matches HDC-A/);
    expect(h.fake.methods()).not.toContain('devices.boot');
  });

  it('passes native PNGs through to artifacts and model pixels even with a zero-height input', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    const root = { index: 0, depth: 0, type: 'Application', rect: { x: 0, y: 0, width: 2, height: 2 } };
    const field = { index: 1, parentIndex: 0, depth: 1, type: 'TextInput', password: true, value: 'private text' };
    const png = encodePng({ width: 2, height: 2, channels: 4, pixels: new Uint8Array(16).fill(255) });
    h.fake.respond('capture.screenshot', (args) => {
      const { path } = args as { path: string };
      writeFileSync(path, png);
      return { path };
    });
    h.fake.respond('capture.snapshot', () => ({ nodes: [
      root,
      { ...field, rect: { x: 0, y: 0, width: 1, height: 1 } },
      { ...field, index: 2, rect: { x: 0, y: 1, width: 1, height: 0 } },
    ] }));
    await h.start();
    await h.open();
    await h.handle.openApp!(undefined, operation());
    const observation = await h.handle.observe!({ pixels: true }, operation());
    expect(JSON.stringify(observation.root)).not.toContain(field.value);
    expect(Buffer.from(observation.pixels!.data)).toEqual(Buffer.from(png));
    const artifact = await h.handle.artifacts!.screenshot({}, operation());
    expect(Buffer.from(await artifact.arrayBuffer())).toEqual(Buffer.from(png));
  });

  it.each(['full', 'interactive'] as const)('keeps visible controls locatable in a truncated %s snapshot', async (snapshot) => {
    const h = harness({ platform: 'harmonyos', device: phone.id, snapshot });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({
      nodes: [{ index: 0, type: 'Button', label: 'Save', ref: 'e1' }],
      truncated: true,
    }));
    await using context = await launch(h.engine);
    await context.app.open();
    expect(await context.screen.getByRole('button', { name: 'Save' }).count()).toBe(1);
  });

  it('allows reading ordinary ArkUI values and protects driver-marked passwords', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    h.fake.respond('capture.snapshot', () => ({ nodes: [
      { index: 0, type: 'Application' },
      { index: 1, parentIndex: 0, type: 'TextInput', identifier: 'name', value: 'Ada', label: 'Name' },
      { index: 2, parentIndex: 0, type: 'RichEditor', identifier: 'notes', value: 'Notes' },
      { index: 3, parentIndex: 0, type: 'TextInput', identifier: 'pin', password: true, value: '1234' },
      { index: 4, parentIndex: 0, type: 'Button', hittable: true, label: 'Ada' },
    ] }));
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    expect(await screen.getByTestId('name').inputValue()).toBe('Ada');
    expect(await screen.getByTestId('name').textContent()).toBe('Name');
    expect(await screen.getByTestId('notes').inputValue()).toBe('Notes');
    expect(await screen.getByRole('button', { name: 'Ada' }).count()).toBe(1);
    await expect(screen.getByTestId('pin').inputValue()).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('reports a refused close for an engine-owned HarmonyOS session', async () => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone]);
    const prepared = await h.prepare();
    h.fake.respond('sessions.close', () => { throw new Error('daemon refused'); });
    await expect(prepared.dispose!({ signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE', message: expect.stringContaining('daemon refused'),
    });
  });

  it('reclaims a dead local owner', async () => {
    const owner = `e2e-h${HOST_TAG}-p2000000000-boot-0123abcd`;
    const caller = createFakeClient({ 'devices.list': () => [{ ...phone, claimedBy: { session: owner } }] });
    const ownerClient = createFakeClient();
    const events: string[] = [];
    ownerClient.respond('sessions.close', () => { events.push('close owner'); });
    caller.respond('apps.open', () => { events.push('open app'); return {}; });
    const pool = new DevicePool({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: phone.id }, (session) => session === owner ? ownerClient.client : caller.client);
    const prepared = await pool.prepareLocal({
      runId: 'new-run', targetName: 'harmony', app: { bundleId: 'com.example.counter' },
      projectRoot: '/project', slots: 1, env: {}, signal: AbortSignal.timeout(1000), log: () => undefined,
    });
    expect(ownerClient.methods()).toEqual(['sessions.close']);
    expect(events).toEqual(['close owner']);
    expect(caller.methods()).not.toContain('apps.open');
    await prepared.dispose?.({ signal: AbortSignal.timeout(1000), timeoutMs: 1000 });
  });

  it('leaves a live local owner alone', async () => {
    const owner = `e2e-h${HOST_TAG}-p${process.pid}-boot-0123abcd`;
    const caller = createFakeClient({ 'devices.list': () => [{ ...phone, claimedBy: { session: owner } }] });
    const ownerClient = createFakeClient();
    const events: string[] = [];
    ownerClient.respond('sessions.close', () => { events.push('close owner'); });
    caller.respond('apps.open', () => { events.push('open app'); return {}; });
    const pool = new DevicePool({ app: { bundleId: 'com.example.counter' }, platform: 'harmonyos', device: phone.id }, (session) => session === owner ? ownerClient.client : caller.client);
    const selected = pool.prepareLocal({
      runId: 'new-run', targetName: 'harmony', app: { bundleId: 'com.example.counter' },
      projectRoot: '/project', slots: 1, env: {}, signal: AbortSignal.timeout(1000), log: () => undefined,
    });
    await expect(selected).rejects.toThrow(/held by session/);
    expect(ownerClient.methods()).not.toContain('sessions.close');
    expect(events).toEqual([]);
  });

  it.each([
    { override: other.id, expected: other.id },
    { override: ' ', expected: phone.id },
  ])('handles --device value $override before opening an app', async ({ override, expected }) => {
    const h = harness({ platform: 'harmonyos', device: phone.id });
    h.fake.respond('devices.list', () => [phone, other]);
    vi.stubEnv('E2E_DEVICE', override);
    const prepared = await h.prepare();
    expect(h.fake.methods()).not.toContain('apps.open');
    await h.start({ resource: prepared.resources![0]! });
    await h.open();
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ serial: expected });
  });

  it('refuses a held phone requested by a launch or reserved by this run', async () => {
    const h = harness({ platform: 'harmonyos' });
    h.fake.respond('devices.list', () => [{ ...phone, claimedBy: { session: 'busy' } }]);
    const unsupported = { code: 'UNSUPPORTED_CAPABILITY' };
    await expect(h.prepare({ overrides: { device: phone.name } })).rejects.toMatchObject(unsupported);
    await expect(h.prepare({ reservedResources: [phone.id] })).rejects.toMatchObject(unsupported);
    expect(h.fake.methods()).toEqual(['devices.list', 'devices.list']);
  });

  it.each([
    { inventory: [], error: /No connected/ },
    { inventory: [{ ...phone, kind: 'emulator' }], error: /No connected/ },
    { inventory: [{ ...phone, booted: false }], error: /No connected/ },
    { inventory: [phone, other], error: /Multiple connected/ },
    { inventory: [{ ...phone, claimedBy: { session: 'busy' } }], code: 'DEVICE_BUSY', error: /held by session "busy"/ },
  ])('refuses an unusable inventory before any device action', async ({ inventory, code = 'ENGINE_FAILURE', error }) => {
    const h = harness({ platform: 'harmonyos' });
    h.fake.respond('devices.list', () => inventory);
    const failure = { code, retryable: false, message: expect.stringMatching(error) };
    await expect(h.prepare()).rejects.toMatchObject(failure);
    await expect(h.start()).rejects.toMatchObject(failure);
    expect(h.fake.methods()).toEqual(['devices.list', 'devices.list', 'sessions.close']);
  });

});
