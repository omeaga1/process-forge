import type { ProcessNode } from '../nodes.js';
import type { UnitOpContract, UnitOpPort } from './contract.js';
import { drawingToDressing, type UnitOpDrawing } from './drawing.js';
import { drawUnitOp, type DrawingKit, type KitPort } from './drawingKits.js';

/**
 * Turns an accepted UnitOpContract into a node the canvas and the engine both
 * understand.
 *
 * This is the last link in the chain the contract work opened up: an engineer
 * describes a unit operation, a sub-agent writes it as a contract, the engine
 * rules on whether it is physically coherent, and then it has to become an
 * actual node on an actual flowsheet. Without this function the loop produced
 * a validated object with nowhere to go.
 *
 * The contract travels on `config.contract`, which is exactly where
 * SimulationEngine.initializeNodes looks for it. Nothing else needs to know the
 * node is contract-driven.
 */

/**
 * A contract port declares what dimension flows through it; a canvas port needs
 * a direction-and-dimension enum pair. Continuous streams are mapped to
 * CONTINUOUS_VOLUME, which is what the existing fluid nodes use.
 */
function toNodePort(port: UnitOpPort): ProcessNode['inputs'][number] {
  const discrete = port.flowDimension === 'DISCRETE_CONTAINER';
  const inlet = port.direction === 'INLET';
  return {
    id: port.id,
    name: port.name,
    type: discrete
      ? inlet
        ? 'DISCRETE_INPUT'
        : 'DISCRETE_OUTPUT'
      : inlet
        ? 'FLUID_INPUT'
        : 'FLUID_OUTPUT',
    flowDimension: discrete ? 'DISCRETE_CONTAINER' : 'CONTINUOUS_VOLUME'
  };
}

export interface ContractNodeOptions {
  /** Canvas position. Defaults to a spot clear of the usual template layout. */
  position?: { x: number; y: number };
  /** Node id. Defaults to a generated one. */
  id?: string;
}

export function contractToProcessNode(
  contract: UnitOpContract,
  options: ContractNodeOptions = {}
): ProcessNode {
  const id =
    options.id ??
    `unitop-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

  return {
    id,
    name: contract.name,
    kind: 'CUSTOM_UNIT_OP',
    position: options.position ?? { x: 320, y: 320 },
    inputs: contract.ports.filter((p) => p.direction === 'INLET').map(toNodePort),
    outputs: contract.ports.filter((p) => p.direction === 'OUTLET').map(toNodePort),
    // The engine reads config.contract. Parameters are mirrored alongside it so
    // the existing property inspector has something to show without needing to
    // understand contracts.
    config: {
      contract,
      ...Object.fromEntries(contract.parameters.map((p) => [p.name, p.value]))
    },
    // Drawn from the contract's own drawing, with each port's nozzle where the
    // author put it. Without one the canvas falls back to a generic vessel.
    ...(contract.drawing ? { dressing: drawingToDressing(contract.drawing, contract.ports) } : {})
  } as ProcessNode;
}

export interface RedrawOptions {
  /** Draw this kit instead of the one the unit's name and archetype choose. */
  kit?: DrawingKit;
  /** A different look of the same kit. Defaults to the unit's own stable variant. */
  variant?: number;
  /**
   * What the engineer asked for in words ("jacketed tank with an agitator"):
   * read with the contract's own description for the kit's settings.
   */
  describe?: string;
}

export interface RedrawResult {
  /** The node's config with the new drawing on its contract. */
  config: ProcessNode['config'];
  /** The canvas dressing drawn from that drawing, each nozzle on its port. */
  dressing: NonNullable<ProcessNode['dressing']>;
  drawing: UnitOpDrawing;
}

/**
 * Redraws a unit that carries its own contract with one of the drawing kits,
 * the same way draw_unit_op does for a model, so an engineer can change how a
 * designed unit looks without an AI. The drawing goes on the contract and the
 * dressing is rebuilt from it, so the two never disagree: what is published or
 * saved is what the canvas shows. Ports are kept, so pipes stay attached.
 * Undefined for a unit with no contract of its own (a palette unit).
 */
export function redrawContractNode(node: ProcessNode, options: RedrawOptions = {}): RedrawResult | undefined {
  const contract = (node.config as { contract?: UnitOpContract }).contract;
  if (!contract || !Array.isArray(contract.ports) || contract.ports.length === 0) return undefined;
  const r = drawUnitOp({
    contract: { ...contract, ports: contract.ports as KitPort[] },
    ...(options.kit ? { kit: options.kit } : {}),
    ...(options.variant !== undefined ? { variant: Math.max(0, Math.floor(options.variant)) % 1_000_000 } : {}),
    ...(options.describe?.trim() ? { description: `${contract.description ?? ''} ${options.describe.trim()}`.trim() } : {})
  });
  const drawing = r.drawing;
  return {
    config: { ...node.config, contract: { ...contract, drawing } } as ProcessNode['config'],
    dressing: drawingToDressing(drawing, contract.ports),
    drawing
  };
}

/**
 * The next variant that actually looks different from the unit's current
 * drawing in the same kit. Some kits have only a few free choices (a conveyor
 * has two looks), so the next number can draw the same thing; this steps past
 * those. Undefined when the kit has no other look, or the unit no contract.
 */
export function anotherLook(node: ProcessNode, options: { kit?: DrawingKit } = {}): RedrawResult | undefined {
  const contract = (node.config as { contract?: UnitOpContract }).contract;
  const current = contract?.drawing;
  const kit = options.kit ?? (current?.origin?.kit as DrawingKit | undefined);
  const first = redrawContractNode(node, kit ? { kit } : {});
  if (!first) return undefined;
  const start = current?.origin?.variant ?? first.drawing.origin?.variant ?? 0;
  const seen = JSON.stringify(current && current.origin?.kit === first.drawing.origin?.kit ? current.shapes : first.drawing.shapes);
  for (let step = 1; step <= 64; step++) {
    const r = redrawContractNode(node, { kit: first.drawing.origin!.kit as DrawingKit, variant: (start + step) % 1_000_000 });
    if (r && JSON.stringify(r.drawing.shapes) !== seen) return r;
  }
  return undefined;
}

/**
 * The dressing a contract unit's own drawing gives, for putting a unit back
 * the way its contract draws it after a template replaced the look.
 * Undefined when the unit has no contract drawing.
 */
export function contractDressing(node: ProcessNode): NonNullable<ProcessNode['dressing']> | undefined {
  const contract = (node.config as { contract?: UnitOpContract }).contract;
  return contract?.drawing ? drawingToDressing(contract.drawing, contract.ports) : undefined;
}
