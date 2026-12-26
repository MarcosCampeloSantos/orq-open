import { useCallback, useEffect, useMemo, useRef, type ComponentRef, type RefObject } from "react";
import { Canvas, useFrame, type RootState } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import type { AgentConfig } from "@orq-open/shared";
import * as THREE from "three";
import { useOrqStore, type EngineLifeState } from "../store/useOrqStore";
import { AgentDesk } from "./AgentDesk";
import { HandoffLines, HANDOFF_LIFETIME_MS } from "./HandoffLine";

// Sala estilo maquete isométrica: piso quadriculado discreto, 2 paredes baixas,
// plantas low-poly e rack de servidor com LED refletindo o motor de execução. Cena leve
// na VRAM: sem sombras, sem pós-processamento, sem HDR; 1 ambient + 1 directional.

export type OfficeControls = ComponentRef<typeof OrbitControls>;

const FLOOR_HALF_X = 9;
const FLOOR_HALF_Z = 6.5;

// Grade de fallback para agentes extras (posições em colisão/fuera de sala):
// linhas centradas primeiro, colunas do centro para fora — nunca colide.
const SLOT_ROWS = [0, 3, -3, 6];
const SLOT_COLS = [0, -2, 2, -4, 4, -6, 6];

export type DeskPlacement = { id: string; x: number; z: number };

export function resolveDeskLayout(agents: AgentConfig[]): DeskPlacement[] {
  const used = new Set<string>();
  const keyOf = (x: number, z: number) => `${x.toFixed(2)}:${z.toFixed(2)}`;
  const out: DeskPlacement[] = [];
  let row = 0;
  let col = 0;

  for (const agent of agents) {
    const rawX = agent.deskPosition?.x;
    const rawZ = agent.deskPosition?.z;
    const fits =
      Number.isFinite(rawX) &&
      Number.isFinite(rawZ) &&
      Math.abs(rawX) <= FLOOR_HALF_X - 1 &&
      Math.abs(rawZ) <= FLOOR_HALF_Z - 1 &&
      !used.has(keyOf(rawX, rawZ));

    let x: number;
    let z: number;
    if (fits) {
      x = rawX;
      z = rawZ;
    } else {
      // avança a grade até um slot livre (sem colidir com mesas existentes)
      while (row < SLOT_ROWS.length && used.has(keyOf(SLOT_COLS[col]!, SLOT_ROWS[row]!))) {
        col += 1;
        if (col >= SLOT_COLS.length) {
          col = 0;
          row += 1;
        }
      }
      if (row < SLOT_ROWS.length) {
        x = SLOT_COLS[col]!;
        z = SLOT_ROWS[row]!;
      } else {
        // sala cheia: fila externa (praticamente inatingível)
        x = FLOOR_HALF_X + 2 + out.length * 2.2;
        z = 0;
      }
    }
    used.add(keyOf(x, z));
    out.push({ id: agent.id, x, z });
  }
  return out;
}

// Piso quadriculado: textura procedural minúscula (64px, 2x2 checks) — nada de
// texturas grandes; NearestFilter mantém o xadrez nítido e barato.
function useCheckerTexture(): THREE.CanvasTexture {
  return useMemo(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#1c2739";
      ctx.fillRect(0, 0, 64, 64);
      ctx.fillStyle = "#172033";
      ctx.fillRect(0, 0, 32, 32);
      ctx.fillRect(32, 32, 32, 32);
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(9, 6.5);
    texture.magFilter = THREE.NearestFilter;
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  }, []);
}

const LED_STYLE: Record<EngineLifeState | "unknown", { color: string; speed: number }> = {
  ready: { color: "#22c55e", speed: 1.6 },
  starting: { color: "#f59e0b", speed: 5 },
  error: { color: "#ef4444", speed: 8 },
  offline: { color: "#475569", speed: 0 },
  unknown: { color: "#334155", speed: 0 },
};

// Rack de servidor simples: o LED frontal reflete o estado do motor de execução.
function ServerRack({ status }: { status: EngineLifeState | null }) {
  const ledMatRef = useRef<THREE.MeshStandardMaterial>(null);
  const style = LED_STYLE[status ?? "unknown"];

  useFrame((frameState) => {
    const mat = ledMatRef.current;
    if (!mat) return;
    mat.emissiveIntensity =
      style.speed === 0
        ? 0.25
        : 0.9 + 0.6 * Math.sin(frameState.clock.elapsedTime * style.speed);
  });

  return (
    <group position={[7.4, 0, -4.6]}>
      <mesh position={[0, 0.95, 0]}>
        <boxGeometry args={[1.0, 1.9, 0.75]} />
        <meshStandardMaterial color="#111c2e" flatShading />
      </mesh>
      {/* ranhuras frontais */}
      {[1.45, 1.1, 0.75].map((y) => (
        <mesh key={y} position={[0, y, 0.39]}>
          <boxGeometry args={[0.82, 0.18, 0.03]} />
          <meshStandardMaterial color="#0b1424" flatShading />
        </mesh>
      ))}
      {/* LED de status do motor */}
      <mesh position={[0, 1.75, 0.39]}>
        <boxGeometry args={[0.6, 0.07, 0.03]} />
        <meshStandardMaterial
          ref={ledMatRef}
          color={style.color}
          emissive={style.color}
          emissiveIntensity={0.9}
          toneMapped={false}
        />
      </mesh>
    </group>
  );
}

function Plant({ position }: { position: [number, number, number] }) {
  return (
    <group position={position}>
      <mesh position={[0, 0.2, 0]}>
        <cylinderGeometry args={[0.2, 0.26, 0.4, 8]} />
        <meshStandardMaterial color="#7c5a3f" flatShading />
      </mesh>
      <mesh position={[0, 0.62, 0]}>
        <icosahedronGeometry args={[0.42, 0]} />
        <meshStandardMaterial color="#3f9e63" flatShading />
      </mesh>
      <mesh position={[0.16, 0.92, 0.08]}>
        <icosahedronGeometry args={[0.24, 0]} />
        <meshStandardMaterial color="#57b877" flatShading />
      </mesh>
    </group>
  );
}

// Sala: piso + 2 paredes baixas + plantas + rack. Memo estático (a rack recebe
// o status do motor como prop).
function Room({ engineStatus }: { engineStatus: EngineLifeState | null }) {
  const floorTexture = useCheckerTexture();
  return (
    <group>
      <mesh rotation-x={-Math.PI / 2} position={[0, 0, 0.5]}>
        <planeGeometry args={[FLOOR_HALF_X * 2, FLOOR_HALF_Z * 2]} />
        <meshStandardMaterial map={floorTexture} />
      </mesh>
      {/* parede de fundo (z-) */}
      <mesh position={[0, 1.2, -FLOOR_HALF_Z + 0.3]}>
        <boxGeometry args={[FLOOR_HALF_X * 2, 2.4, 0.25]} />
        <meshStandardMaterial color="#243147" flatShading />
      </mesh>
      {/* parede lateral (x-) */}
      <mesh position={[-FLOOR_HALF_X + 0.3, 1.2, 0.5]}>
        <boxGeometry args={[0.25, 2.4, FLOOR_HALF_Z * 2]} />
        <meshStandardMaterial color="#1f2b40" flatShading />
      </mesh>
      <Plant position={[-7.9, 0, -5.2]} />
      <Plant position={[8.0, 0, 5.9]} />
      <ServerRack status={engineStatus} />
    </group>
  );
}

// Garante que reset() do OrbitControls volte exatamente ao enquadramento
// inicial (target configurado via prop é aplicado após a construção).
function ControlsStateSaver({ controlsRef }: { controlsRef: RefObject<OfficeControls | null> }) {
  useEffect(() => {
    controlsRef.current?.saveState();
  }, [controlsRef]);
  return null;
}

type OfficeSceneProps = {
  agents: AgentConfig[];
  selectedAgentId: string | null;
  engineStatus: EngineLifeState | null;
  onSelectAgent: (agentId: string) => void;
  controlsRef: RefObject<OfficeControls | null>;
  onContextLost: (reason: string) => void;
};

export function OfficeScene({
  agents,
  selectedAgentId,
  engineStatus,
  onSelectAgent,
  controlsRef,
  onContextLost,
}: OfficeSceneProps) {
  const lastHandoffs = useOrqStore((s) => s.lastHandoffs);
  const pruneHandoffs = useOrqStore((s) => s.pruneHandoffs);

  // Poda automática dos handoffs expirados (~5s): o arco some sozinho.
  useEffect(() => {
    const id = setInterval(() => pruneHandoffs(HANDOFF_LIFETIME_MS), 1000);
    return () => clearInterval(id);
  }, [pruneHandoffs]);

  const placements = useMemo(() => resolveDeskLayout(agents), [agents]);
  const positionById = useMemo(() => {
    const map = new Map<string, [number, number]>();
    for (const placement of placements) map.set(placement.id, [placement.x, placement.z]);
    return map;
  }, [placements]);
  const positionOf = useCallback(
    (agentId: string) => positionById.get(agentId) ?? null,
    [positionById],
  );

  const recentHandoffs = useMemo(
    () => lastHandoffs.filter((item) => Date.now() - item.at < HANDOFF_LIFETIME_MS),
    // reavalia a cada mudança no store (novo handoff ou poda)
    [lastHandoffs],
  );

  const handleContextLost = useCallback(
    (event: Event) => {
      event.preventDefault();
      onContextLost("contexto WebGL perdido");
    },
    [onContextLost],
  );

  const handleCreated = useCallback(
    (state: RootState) => {
      const canvas = state.gl.domElement;
      canvas.addEventListener("webglcontextlost", handleContextLost, false);
      canvas.addEventListener("webglcontextcreationerror", handleContextLost, false);
    },
    [handleContextLost],
  );

  return (
    <Canvas
      dpr={[1, 1.5]}
      gl={{ antialias: true, powerPreference: "default" }}
      shadows={false}
      camera={{ position: [7.5, 7, 9.5], fov: 42, near: 0.1, far: 120 }}
      onCreated={handleCreated}
    >
      {/* Fundo dark slate harmonizado com a sidebar */}
      <color attach="background" args={["#0f172a"]} />
      <fog attach="fog" args={["#0f172a", 30, 70]} />

      <ambientLight intensity={0.6} />
      <directionalLight position={[6, 10, 5]} intensity={1.2} />

      <Room engineStatus={engineStatus} />

      {placements.map((placement) => {
        const agent = agents.find((candidate) => candidate.id === placement.id);
        if (!agent) return null;
        return (
          <AgentDesk
            key={agent.id}
            agent={agent}
            position={[placement.x, placement.z]}
            selected={selectedAgentId === agent.id}
            onSelectAgent={onSelectAgent}
          />
        );
      })}

      <HandoffLines items={recentHandoffs} positionOf={positionOf} />

      <OrbitControls
        ref={controlsRef}
        target={[0, 0.6, 1]}
        enableDamping
        dampingFactor={0.08}
        enablePan={false}
        minPolarAngle={0.25}
        maxPolarAngle={Math.PI / 2 - 0.07}
        minDistance={5}
        maxDistance={26}
      />
      <ControlsStateSaver controlsRef={controlsRef} />
    </Canvas>
  );
}
