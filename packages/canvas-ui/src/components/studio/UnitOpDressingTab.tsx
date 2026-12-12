import React, { useState, useEffect } from 'react';
import { useTheme } from '../../hooks/useTheme.js';
import {
  type ProcessNode,
  type UnitOpDressing,
  type InternalsDressing,
  type TemplateFamily,
  type TemplateRouting,
  type DrawingKit,
  type UnitOpContract,
  DRAWING_KITS,
  DRAWING_KIT_SUMMARY,
  anotherLook,
  contractDressing,
  redrawContractNode,
  routeDrawingKit,
  synthesizeEquipmentDrawing
} from '@process-forge/protocol';
import { TemplateChoice } from './TemplateChoice.js';
import { NozzlePlacementEditor } from '../../nozzles/NozzlePlacementEditor.js';
import type { NodeShape } from '../../nozzles/nozzleLayout.js';
import { Sliders, PenTool, RotateCcw, Shuffle } from 'lucide-react';

/** A kit's name for the picker: "heat-exchanger" reads "Heat exchanger". */
const kitLabel = (k: DrawingKit) => k.charAt(0).toUpperCase() + k.slice(1).replace(/-/g, ' ');

interface UnitOpDressingTabProps {
  node: ProcessNode;
  onUpdateDressing: (updatedDressing: UnitOpDressing) => void;
  /** Dressing and ports together: an inlet/outlet nozzle may add a port. */
  onUpdateShape?: (shape: NodeShape) => void;
  connectedPortIds?: ReadonlySet<string>;
  /**
   * Redraw a designed unit with a kit: the drawing on its contract and the
   * dressing from it, as one change. Without it, the kit controls are hidden.
   */
  onRedraw?: (config: ProcessNode['config'], dressing: UnitOpDressing) => void;
}

export const UnitOpDressingTab: React.FC<UnitOpDressingTabProps> = ({ node, onUpdateDressing, onUpdateShape, connectedPortIds, onRedraw }) => {
  const { palette } = useTheme();
  const OsakaJadePalette = palette;
  const defaultInternals = {
    agitatorType: node.kind === 'BATCH_REACTOR' ? ('pitched_blade' as const) : ('none' as const),
    hasJacket: node.kind === 'BATCH_REACTOR',
    jacketType: 'steam' as const,
    baffleCount: 4,
    packingType: 'none' as const,
    hasDemister: false,
    hasSprayHeader: false
  };

  const initialDressing: UnitOpDressing = {
    ...node.dressing,
    nozzles: node.dressing?.nozzles || [],
    internals: {
      ...defaultInternals,
      ...(node.dressing?.internals || {})
    }
  };

  const [dressing, setDressing] = useState<UnitOpDressing>(initialDressing);
  const [aiPrompt, setAiPrompt] = useState<string>('');
  const [lastForge, setLastForge] = useState<{
    prompt: string;
    routing: TemplateRouting;
    current: TemplateFamily;
  } | null>(null);

  useEffect(() => {
    if (node.dressing) {
      setDressing({
        ...node.dressing,
        nozzles: node.dressing.nozzles || [],
        internals: {
          ...defaultInternals,
          ...(node.dressing.internals || {})
        }
      });
    }
  }, [node.id, node.dressing]);

  const contract = (node.config as { contract?: UnitOpContract }).contract;
  const canRedraw = Boolean(onRedraw && contract && contract.ports?.length);
  const drawnKit = (contract?.drawing?.origin?.kit as DrawingKit | undefined) ?? undefined;
  const currentKit: DrawingKit = drawnKit && (DRAWING_KITS as readonly string[]).includes(drawnKit)
    ? drawnKit
    : routeDrawingKit({ name: contract?.name ?? node.name, description: contract?.description ?? '', ...(contract?.archetype ? { archetype: contract.archetype } : {}) }).kit;
  const [lookNote, setLookNote] = useState<string | null>(null);
  useEffect(() => setLookNote(null), [node.id]);

  const applyRedraw = (r: ReturnType<typeof redrawContractNode>) => {
    if (!r || !onRedraw) return;
    // Keep the engineer's own drawing notes; the shapes and nozzles come from the kit.
    const next: UnitOpDressing = { ...r.dressing, ...(dressing.colorAccent ? { colorAccent: dressing.colorAccent } : {}), ...(dressing.notes ? { notes: dressing.notes } : {}) };
    setDressing(next);
    setLastForge(null);
    onRedraw(r.config, next);
  };

  const handlePickKit = (kit: DrawingKit) => {
    setLookNote(null);
    applyRedraw(redrawContractNode(node, { kit }));
  };

  const handleAnotherLook = () => {
    const r = anotherLook(node, { kit: currentKit });
    if (!r) {
      setLookNote(`The ${kitLabel(currentKit).toLowerCase()} kit has no other look for this unit. Try another kit.`);
      return;
    }
    setLookNote(null);
    applyRedraw(r);
  };

  const drawsInternals = !dressing.customSvgShell && node.kind === 'BATCH_REACTOR' && !(node.config as { contract?: { drawing?: unknown } }).contract?.drawing;

  /**
   * A designed unit's drawing lives on its contract, so words draw it with the
   * kit they name: the canvas, a saved unit and a Library listing then show the
   * same drawing. The older SVG templates only change the canvas picture.
   */
  const handleDescribeDesigned = (text: string) => {
    const routed = routeDrawingKit({ description: text });
    if (routed.source !== 'description') {
      setLookNote(`No drawing kit matches "${text.trim()}". Pick the closest under Equipment, then reshape it.`);
      return;
    }
    applyRedraw(redrawContractNode(node, { kit: routed.kit, describe: text }));
    setLookNote(`Drawn as a ${kitLabel(routed.kit).toLowerCase()} from your words, on this unit's contract.`);
  };

  const handleForgeDrawing = (promptToUse?: string, family?: TemplateFamily) => {
    const text = promptToUse || aiPrompt;
    if (!text.trim()) return;
    if (canRedraw) {
      handleDescribeDesigned(text);
      return;
    }
    // A template match is instant and involves no model.
    {
      const context = { kind: node.kind, machineName: node.name };
      // The description's own routing is kept even after a pick, so the
      // choice stays on offer and a second pick can undo the first.
      const auto = synthesizeEquipmentDrawing(text, context);
      const dwg = family ? synthesizeEquipmentDrawing(text, { ...context, family }) : auto;
      setLastForge({ prompt: text, routing: auto.routing, current: family ?? auto.routing.family });
      const updated: UnitOpDressing = {
        ...dressing,
        customSvgShell: dwg.svgShell,
        customSvgDetails: dwg.svgDetails,
        viewBox: dwg.viewBox,
        defaultSize: dwg.defaultSize,
        drawingPrompt: text,
        generatedBySubAgent: false,
        nozzles: dwg.nozzles,
        internals: {
          agitatorType: dwg.internals.agitatorType ?? dressing.internals.agitatorType ?? 'none',
          hasJacket: dwg.internals.hasJacket ?? dressing.internals.hasJacket ?? false,
          jacketType: dwg.internals.jacketType ?? dressing.internals.jacketType ?? 'none',
          baffleCount: dwg.internals.baffleCount ?? dressing.internals.baffleCount ?? 0,
          packingType: dwg.internals.packingType ?? dressing.internals.packingType ?? 'none',
          hasDemister: dwg.internals.hasDemister ?? dressing.internals.hasDemister ?? false,
          hasSprayHeader: dwg.internals.hasSprayHeader ?? dressing.internals.hasSprayHeader ?? false,
          trayCount: dwg.internals.trayCount ?? dressing.internals.trayCount
        }
      };
      setDressing(updated);
      onUpdateDressing(updated);
    }
  };

  const handleResetToStandard = () => {
    // A designed unit goes back to the drawing on its contract, not to a blank vessel.
    const own = contractDressing(node);
    if (!own && canRedraw) {
      // No drawing on the contract yet (a hand-drawn outline): draw it with its kit.
      setLookNote(null);
      applyRedraw(redrawContractNode(node, { kit: currentKit }));
      return;
    }
    if (own) {
      const updated: UnitOpDressing = { ...own, ...(dressing.colorAccent ? { colorAccent: dressing.colorAccent } : {}), ...(dressing.notes ? { notes: dressing.notes } : {}) };
      setDressing(updated);
      setLastForge(null);
      onUpdateDressing(updated);
      return;
    }
    const updated: UnitOpDressing = {
      ...dressing,
      customSvgShell: undefined,
      customSvgDetails: undefined,
      viewBox: undefined,
      defaultSize: undefined,
      drawingPrompt: undefined,
      generatedBySubAgent: false
    };
    setDressing(updated);
    onUpdateDressing(updated);
  };

  const handleUpdateInternals = (updates: Partial<InternalsDressing>) => {
    const updated: UnitOpDressing = {
      ...dressing,
      internals: {
        ...dressing.internals,
        ...updates
      }
    };
    setDressing(updated);
    onUpdateDressing(updated);
  };



  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', height: '100%', overflowY: 'auto', padding: '16px' }}>
      {/* AI Vector CAD Synthesis Section */}
      <div
        style={{
          padding: '14px 16px',
          backgroundColor: OsakaJadePalette.background.surfaceElevated,
          borderRadius: '8px',
          border: `1px solid ${OsakaJadePalette.border.default}`,
          display: 'flex',
          flexDirection: 'column',
          gap: '12px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <PenTool size={15} color={OsakaJadePalette.text.secondary} />
            <span style={{ fontSize: 14, fontWeight: 700, color: OsakaJadePalette.text.primary, letterSpacing: '-0.01em' }}>
              Drawing
            </span>
          </div>

          {dressing.customSvgShell && (!contract?.drawing || dressing.customSvgShell !== contractDressing(node)?.customSvgShell) && (
            <button
              onClick={handleResetToStandard}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                fontSize: 11,
                fontWeight: 600,
                padding: '3px 8px',
                backgroundColor: OsakaJadePalette.background.surface,
                border: `1px solid ${OsakaJadePalette.border.strong}`,
                borderRadius: '4px',
                color: OsakaJadePalette.text.secondary,
                cursor: 'pointer',
                transition: 'all 0.15s ease'
              }}
              title={contract?.drawing ? "Go back to the drawing on this unit's contract" : canRedraw ? `Draw this unit with the ${kitLabel(currentKit).toLowerCase()} kit` : 'Go back to the standard drawing for this kind of unit'}
            >
              <RotateCcw size={11} />
              <span>Reset drawing</span>
            </button>
          )}
        </div>

        {canRedraw && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <label htmlFor="pf-drawing-kit" style={{ fontSize: 12, color: OsakaJadePalette.text.muted, whiteSpace: 'nowrap' }}>
                Equipment
              </label>
              <select
                id="pf-drawing-kit"
                className="pf-select"
                aria-label="Draw this unit as"
                value={currentKit}
                title={DRAWING_KIT_SUMMARY[currentKit]}
                onChange={(e) => handlePickKit(e.target.value as DrawingKit)}
              >
                {DRAWING_KITS.map((k) => (
                  <option key={k} value={k} title={DRAWING_KIT_SUMMARY[k]}>
                    {kitLabel(k)}
                  </option>
                ))}
              </select>
              <button
                onClick={handleAnotherLook}
                title="Draw the same equipment with different free choices: panels, lamp, proportions"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '7px 12px',
                  backgroundColor: OsakaJadePalette.background.surface,
                  border: `1px solid ${OsakaJadePalette.border.strong}`,
                  borderRadius: '6px',
                  color: OsakaJadePalette.text.primary,
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap'
                }}
              >
                <Shuffle size={13} />
                <span>Another look</span>
              </button>
            </div>
            <p style={{ margin: 0, fontSize: 12, color: OsakaJadePalette.text.muted, lineHeight: 1.45 }}>
              {lookNote ??
                `Drawn from this unit's contract, with a nozzle on every port and its moving parts. The drawing is saved on the contract, so it is what you publish. ${DRAWING_KIT_SUMMARY[currentKit]}`}
            </p>
          </div>
        )}

        {/* CAD Preset Selection & Synthesis Controls */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            {/* Clean Dropdown for Presets: a palette unit's picture only (a designed unit uses Equipment above). */}
            {!canRedraw && (
            <select
              className="pf-select"
              aria-label="Start the drawing from a template"
              value=""
              onChange={(e) => {
                if (e.target.value) {
                  setAiPrompt(e.target.value);
                  handleForgeDrawing(e.target.value);
                }
              }}
            >
              <option value="">Start from a template…</option>
              <option value="Jacketed CSTR with Rushton turbine and relief vent">Jacketed CSTR</option>
              <option value="Vertical distillation tower with 6 sieve trays and top reflux nozzle">Distillation Tower</option>
              <option value="Spherical LPG storage vessel with relief nozzle on support legs">Spherical LPG Tank</option>
              <option value="Cyclone separator for vapor-solid particulate separation">Cyclone Separator</option>
              <option value="Horizontal shell and tube heat exchanger with baffles">Shell & Tube Exchanger</option>
              <option value="Twin-fluid spray atomizer with conical droplet dispersion">Spray Atomizer</option>
            </select>
            )}

            {/* Prompt Input */}
            <input
              type="text"
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleForgeDrawing();
              }}
              placeholder={canRedraw ? "Or describe it: 'jacketed tank with an agitator'" : "Or describe it: 'column with 12 trays'"}
              style={{
                flex: 1,
                backgroundColor: OsakaJadePalette.background.surface,
                border: `1px solid ${OsakaJadePalette.border.default}`,
                borderRadius: '6px',
                padding: '7px 12px',
                color: OsakaJadePalette.text.primary,
                fontSize: 13,
                outline: 'none'
              }}
            />

            {/* Action Button */}
            <button
              onClick={() => handleForgeDrawing()}
              disabled={!aiPrompt.trim()}
              style={{
                padding: '7px 14px',
                backgroundColor: !aiPrompt.trim() ? OsakaJadePalette.background.surface : OsakaJadePalette.jade[500],
                color: !aiPrompt.trim() ? OsakaJadePalette.text.muted : OsakaJadePalette.text.inverse,
                border: `1px solid ${!aiPrompt.trim() ? OsakaJadePalette.border.default : OsakaJadePalette.jade[400]}`,
                borderRadius: '6px',
                fontWeight: 600,
                fontSize: 13,
                cursor: !aiPrompt.trim() ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                whiteSpace: 'nowrap'
              }}
            >
              <PenTool size={13} />
              <span>Draw it</span>
            </button>
          </div>
          {lastForge && (
            <TemplateChoice
              routing={lastForge.routing}
              current={lastForge.current}
              onPick={(family) => handleForgeDrawing(lastForge.prompt, family)}
            />
          )}
        </div>
      </div>

      {/* CAD Dressing Studio Sections - Vertically stacked for clean drawer layout */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', width: '100%' }}>
        {/* Nozzles: placed on the drawing, in canvas proportions. */}
        <NozzlePlacementEditor
          node={node}
          connectedPortIds={connectedPortIds}
          onChange={(shape) => {
            if (onUpdateShape) onUpdateShape(shape);
            else onUpdateDressing(shape.dressing);
          }}
        />

        {/* The agitator and jacket are drawn on the built-in reactor shell only: elsewhere they would change nothing. */}
        {drawsInternals && (
        <div
          style={{
            width: '100%',
            padding: '16px',
            borderRadius: '8px',
            backgroundColor: OsakaJadePalette.background.surface,
            border: `1px solid ${OsakaJadePalette.border.default}`
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '14px' }}>
            <Sliders size={16} color={OsakaJadePalette.jade[400]} />
            <span style={{ fontWeight: 700, fontSize: 14, color: OsakaJadePalette.text.primary }}>
              Drawing details
            </span>
          </div>
          <p style={{ margin: '-8px 0 12px', fontSize: 12, color: OsakaJadePalette.text.muted, lineHeight: 1.45 }}>
            How the unit is drawn. They do not change how it is simulated: its contract does that, on the Design tab.
          </p>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
            {/* Agitator Selection */}
            <div>
              <label htmlFor="pf-dressing-1" style={{ display: 'block', fontSize: 12, color: OsakaJadePalette.text.muted, marginBottom: '4px' }}>
                Agitator Impeller
              </label>
              <select id="pf-dressing-1"
                className="pf-select"
                value={dressing.internals.agitatorType}
                onChange={(e) => handleUpdateInternals({ agitatorType: e.target.value as any })}
              >
                <option value="none">None (Static Vessel)</option>
                <option value="pitched_blade">Pitched Blade Turbine (45° Axial)</option>
                <option value="rushton">Rushton Turbine (Radial High-Shear)</option>
                <option value="anchor">Anchor Impeller (High-Viscosity)</option>
                <option value="propeller">Marine Propeller (Low-Viscosity Blending)</option>
              </select>
            </div>

            {/* Utility Jacket Toggle */}
            <div>
              <label htmlFor="pf-dressing-2" style={{ display: 'block', fontSize: 12, color: OsakaJadePalette.text.muted, marginBottom: '4px' }}>
                Thermal Jacket
              </label>
              <select id="pf-dressing-2"
                className="pf-select"
                value={dressing.internals.hasJacket ? dressing.internals.jacketType : 'none'}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'none') {
                    handleUpdateInternals({ hasJacket: false, jacketType: 'none' });
                  } else {
                    handleUpdateInternals({ hasJacket: true, jacketType: val as any });
                  }
                }}
              >
                <option value="none">No Jacket (Bare Shell)</option>
                <option value="steam">Steam Heating Jacket (150 psi)</option>
                <option value="water">Chilled-water cooling jacket</option>
                <option value="glycol">Refrigerated Glycol Jacket (-10°C)</option>
                <option value="electric">Electric heat tracing</option>
              </select>
            </div>

          </div>
        </div>
        )}

      </div>
    </div>
  );
};

export default UnitOpDressingTab;
