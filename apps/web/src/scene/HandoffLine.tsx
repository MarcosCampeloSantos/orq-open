import { useEffect, useMemo, useRef } from "react";
import { useFrame } from "@react-three/fiber";
import * as THREE from "three";
import type { HandoffItem } from "../store/useOrqStore";

// Arcos animados de handoff: partícula viajando do agente de origem para o de
// destino. Cada arco vive ~5s (HANDOFF_LIFETIME_MS) e some sozinho — a poda do
// store (pruneHandoffs) remove o item da lista quando expira.

export const HANDOFF_LIFETIME_MS = 5000;

const LINE_COLOR = "#818cf8"; // indigo (mesma família do estado "handoff")
const PARTICLE_COLOR = "#c7d2fe";

type HandoffLineProps = {
  item: HandoffItem;
  /** Posições [x, z] já resolvidas no piso para origem e destino. */
  from: [number, number];
  to: [number, number];
};

export function HandoffLine({ item, from, to }: HandoffLineProps) {
  // Curva + geometria criadas uma única vez por handoff (fora do loop).
  const { curve, line } = useMemo(() => {
    const start = new THREE.Vector3(from[0], 0.5, from[1]);
    const end = new THREE.Vector3(to[0], 0.5, to[1]);
    const mid = new THREE.Vector3(
      (from[0] + to[0]) / 2,
      1.6 + start.distanceTo(end) * 0.25,
      (from[1] + to[1]) / 2,
    );
    const bezier = new THREE.QuadraticBezierCurve3(start, mid, end);
    const geometry = new THREE.BufferGeometry().setFromPoints(bezier.getPoints(28));
    const material = new THREE.LineBasicMaterial({
      color: LINE_COLOR,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
    });
    const lineObject = new THREE.Line(geometry, material);
    return { curve: bezier, line: lineObject };
  }, [from, to]);

  // Limpeza explícita de GPU ao desmontar (primitive não é auto-disposed).
  useEffect(() => {
    return () => {
      line.geometry.dispose();
      (line.material as THREE.LineBasicMaterial).dispose();
    };
  }, [line]);

  const particleRef = useRef<THREE.Mesh>(null);
  // Vetor alvo reutilizado (sem alocação dentro do useFrame).
  const target = useMemo(() => new THREE.Vector3(), []);

  useFrame(() => {
    const age = (Date.now() - item.at) / HANDOFF_LIFETIME_MS;
    const material = line.material as THREE.LineBasicMaterial;
    const particle = particleRef.current;
    if (age >= 1) {
      material.opacity = 0;
      if (particle) particle.visible = false;
      return;
    }
    // Partícula viaja de origem → destino durante toda a vida do arco.
    curve.getPoint(age, target);
    if (particle) {
      particle.visible = true;
      particle.position.copy(target);
      const pulse = 1 + 0.25 * Math.sin(Date.now() * 0.012);
      particle.scale.setScalar(pulse);
    }
    // Fade final: linha + partícula desvanecem nos últimos 30% da vida.
    const fade = age < 0.7 ? 1 : 1 - (age - 0.7) / 0.3;
    material.opacity = 0.55 * fade;
  });

  // Origem e destino no mesmo lugar: arco degenerado, não renderiza.
  if (Math.abs(from[0] - to[0]) < 0.01 && Math.abs(from[1] - to[1]) < 0.01) return null;

  return (
    <group>
      <primitive object={line} />
      <mesh ref={particleRef}>
        <sphereGeometry args={[0.08, 8, 8]} />
        <meshBasicMaterial color={PARTICLE_COLOR} toneMapped={false} transparent opacity={0.95} />
      </mesh>
    </group>
  );
}

type HandoffLinesProps = {
  items: HandoffItem[];
  /** Resolve a posição [x, z] no piso de um agente; null se desconhecido. */
  positionOf: (agentId: string) => [number, number] | null;
};

export function HandoffLines({ items, positionOf }: HandoffLinesProps) {
  return (
    <>
      {items.map((item) => {
        const from = positionOf(item.fromAgentId);
        const to = positionOf(item.toAgentId);
        if (!from || !to) return null;
        return <HandoffLine key={`${item.taskId}-${item.at}`} item={item} from={from} to={to} />;
      })}
    </>
  );
}
