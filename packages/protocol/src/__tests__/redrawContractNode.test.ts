/**
 * An engineer redraws a designed unit from the studio's Drawing tab with a
 * kit, without a model: the drawing lands on the contract and the canvas
 * dressing is rebuilt from it, so what is saved or published is what shows.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CASE_PACKER_CONTRACT,
  anotherLook,
  contractDressing,
  contractToProcessNode,
  createStandardUnitOp,
  findStandardUnitOp,
  redrawContractNode,
  type UnitOpContract
} from '../index.js';

const node = () => contractToProcessNode(CASE_PACKER_CONTRACT, { id: 'cp-1' });
const contractOf = (config: unknown) => (config as { contract: UnitOpContract }).contract;

describe('redrawContractNode', () => {
  it('draws the chosen kit onto the contract and the dressing together', () => {
    const r = redrawContractNode(node(), { kit: 'machine' });
    assert.ok(r);
    assert.equal(r.drawing.origin?.kit, 'machine');
    assert.deepEqual(contractOf(r.config).drawing, r.drawing);
    assert.ok(r.dressing.customSvgShell && r.dressing.customSvgShell.length > 0);
    assert.deepEqual(contractDressing({ ...node(), config: r.config }), r.dressing);
  });

  it('keeps every port linked to a nozzle, so pipes stay attached', () => {
    const n = node();
    const r = redrawContractNode(n, { kit: 'conveyor', variant: 7 })!;
    const portIds = [...n.inputs, ...n.outputs].map((p) => p.id).sort();
    const linked = r.dressing.nozzles.map((z) => z.portId).filter(Boolean).sort();
    assert.deepEqual(linked, portIds);
  });

  it("reads the engineer's words for the kit's settings: a column with 12 trays has more trays than one with 5", () => {
    const trays = (d: { shapes: { type: string; tone?: string }[] }) => d.shapes.filter((s) => s.type === 'line' && s.tone === 'outline').length;
    const twelve = redrawContractNode(node(), { kit: 'column', describe: 'column with 12 trays' })!;
    const five = redrawContractNode(node(), { kit: 'column', describe: 'column with 5 trays' })!;
    assert.equal(twelve.drawing.origin?.kit, 'column');
    assert.ok(trays(twelve.drawing) > trays(five.drawing));
  });

  it('draws the same look for the same variant', () => {
    const a = redrawContractNode(node(), { kit: 'pump', variant: 1 })!;
    const b = redrawContractNode(node(), { kit: 'pump', variant: 1 })!;
    assert.deepEqual(a.drawing, b.drawing);
    assert.equal(a.drawing.origin?.variant, 1);
  });

  it('another look steps past variants that draw the same, and keeps the kit', () => {
    // The conveyor kit has only two looks, so the next number often draws the same thing.
    const first = redrawContractNode(node(), { kit: 'conveyor', variant: 0 })!;
    const placed = { ...node(), config: first.config, dressing: first.dressing };
    const next = anotherLook(placed)!;
    assert.ok(next);
    assert.equal(next.drawing.origin?.kit, 'conveyor');
    assert.notDeepEqual(next.drawing.shapes, first.drawing.shapes);
    const back = anotherLook({ ...placed, config: next.config, dressing: next.dressing })!;
    assert.notDeepEqual(back.drawing.shapes, next.drawing.shapes);
  });

  it('another look in a kit the unit is not drawn with yet starts that kit', () => {
    const next = anotherLook(node(), { kit: 'carbonator' })!;
    assert.equal(next.drawing.origin?.kit, 'carbonator');
  });

  it('keeps the rest of the contract and config as they were', () => {
    const n = node();
    const r = redrawContractNode(n)!;
    const { drawing: _a, ...before } = contractOf(n.config);
    const { drawing: _b, ...after } = contractOf(r.config);
    assert.deepEqual(after, before);
    for (const p of CASE_PACKER_CONTRACT.parameters) assert.equal((r.config as Record<string, unknown>)[p.name], p.value);
  });

  it('does nothing for a palette unit with no contract of its own', () => {
    const item = findStandardUnitOp('pump')!;
    const pump = createStandardUnitOp(item);
    if ((pump.config as { contract?: unknown }).contract) return; // a designed standard unit: covered above
    assert.equal(redrawContractNode(pump), undefined);
    assert.equal(contractDressing(pump), undefined);
  });
});
