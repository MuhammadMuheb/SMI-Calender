const { test } = require('node:test');
const assert = require('node:assert/strict');

async function watch() {
  const { readOfficePosition } = await import('../src/features/attendance/officePosition.ts');
  const device = {
    watchPosition(success, error, options) {
      this.success = success;
      this.error = error;
      assert.equal(options.maximumAge, 0);
      return 0;
    },
    clearWatch(id) { assert.equal(id, 0); this.cleared = true; },
  };
  const result = readOfficePosition(device, coords => coords.latitude === 42);
  return { device, result };
}
function position(latitude, accuracy) { return { coords: { latitude, longitude: 12, accuracy } }; }

test('office check-in waits for GPS when the first network fix is outside', async () => {
  const { device, result } = await watch();
  device.success(position(40, 1200));
  device.error({ code: 2 });
  const inside = position(42, 15);
  device.success(inside);
  assert.equal(await result, inside);
  assert.equal(device.cleared, true);
});

test('the best outside fix is available for server validation when the watch times out', async () => {
  const { device, result } = await watch();
  const best = position(40, 20);
  device.success(best);
  device.success(position(41, 1200));
  device.error({ code: 3 });
  assert.equal(await result, best);
  assert.equal(device.cleared, true);
});

test('permission denial discards earlier readings and stops the watch', async () => {
  const { device, result } = await watch();
  device.success(position(40, 1200));
  device.error({ code: 1 });
  await assert.rejects(result, { code: 1 });
  assert.equal(device.cleared, true);
});
