import { useEffect, useRef, useState } from "react";
import { useFrame } from "@react-three/fiber";
import { Html } from "@react-three/drei";
import type { AgentConfig } from "@orq-open/shared";
import * as THREE from "three";
import { deskVisual } from "./waitingVisual";

// Estação low-poly de um agente: mesa + cadeira + monitor (tela emissiva na cor
// do estado) + avatar estilizado. Animações sutis via useFrame SEM alocação no
// loop (toda mutação é em refs/escalares). Clique em mesa/avatar seleciona o
// agente; anel de seleção/hover no piso + cursor pointer.

type AgentDeskProps = {
  agent: AgentConfig;
  /** Posição resolvida no piso (fallback de grade já aplicado pelo pai). */
  position: [number, number];
  selected: boolean;
  onSelectAgent: (agentId: string) => void;
};

const ARM_BASE_ROTATION = -0.95; // braços apoiados na direção do teclado

export function AgentDesk({ agent, position, selected, onSelectAgent }: AgentDeskProps) {
  const [hovered, setHovered] = useState(false);
  // Estado base + overlay de espera (waitingReason): badge/anel/tela seguem a
  // família de cor do motivo quando o agente está parado esperando (delegação,
  // aprovação, fila...). Sem espera, é o stateVisual do estado.
  const visual = deskVisual(agent);
  const enabled = agent.enabled;

  const torsoRef = useRef<THREE.Group>(null);
  const headRef = useRef<THREE.Group>(null);
  const armLeftRef = useRef<THREE.Group>(null);
  const armRightRef = useRef<THREE.Group>(null);
  const haloRef = useRef<THREE.Group>(null);
  const indicatorRef = useRef<THREE.Mesh>(null);
  const ringRef = useRef<THREE.Mesh>(null);
  const ringMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const screenMatRef = useRef<THREE.MeshStandardMaterial>(null);
  const stationRef = useRef<THREE.Group>(null);

  // Cursor pointer enquanto o ponteiro está sobre a estação (limpeza no unmount).
  useEffect(() => {
    return () => {
      document.body.style.cursor = "";
    };
  }, []);

  useFrame((frameState, delta) => {
    const t = frameState.clock.elapsedTime;
    const torso = torsoRef.current;
    const head = headRef.current;
    const armLeft = armLeftRef.current;
    const armRight = armRightRef.current;
    const halo = haloRef.current;
    const indicator = indicatorRef.current;
    const ring = ringRef.current;
    const ringMat = ringMatRef.current;
    const screenMat = screenMatRef.current;
    const station = stationRef.current;
    if (
      !torso || !head || !armLeft || !armRight || !halo ||
      !indicator || !ring || !ringMat || !screenMat || !station
    ) {
      return;
    }

    // Agente desabilitado: estação apagada, sem animação.
    if (!enabled) {
      station.scale.setScalar(1);
      station.rotation.z = 0;
      torso.scale.setScalar(1);
      head.position.y = 0;
      armLeft.rotation.x = ARM_BASE_ROTATION;
      armRight.rotation.x = ARM_BASE_ROTATION;
      halo.visible = false;
      indicator.visible = false;
      screenMat.emissiveIntensity = 0.06;
      ringMat.opacity = 0.12;
      ring.scale.setScalar(1);
      return;
    }

    const attention = selected || hovered;
    // Base do anel do piso: hover/seleção ampliam e intensificam.
    const ringBase = attention ? 1.1 : 1;
    const ringOpacity = attention ? 0.85 : 0.35 + visual.priority * 0.08;

    // Escalares do frame (valores neutros = respiração suave do idle).
    let torsoScaleY = 1 + 0.02 * Math.sin(t * 1.6);
    let headBob = 0.01 * Math.sin(t * 1.6);
    let armLeftRot = ARM_BASE_ROTATION;
    let armRightRot = ARM_BASE_ROTATION;
    let screenIntensity = 0.9;
    let ringPulse = 1;
    let haloVisible = false;
    let haloSpin = 0;
    let haloBob = 0;
    let indicatorVisible = false;
    let indicatorScale = 1;
    let indicatorBob = 0;
    let indicatorSpin = 0;
    let stationPop = 1;

    switch (agent.state) {
      case "queued": {
        // pulso lento no anel + tela.
        const pulse = Math.max(0, Math.sin(t * 1.8));
        ringPulse = 1 + 0.06 * pulse;
        screenIntensity = 0.7 + 0.25 * pulse;
        break;
      }
      case "thinking": {
        // inclinação leve + anel flutuante girando.
        torsoScaleY = 1 + 0.015 * Math.sin(t * 1.2);
        headBob = 0;
        haloVisible = true;
        haloSpin = delta * 1.6;
        haloBob = 0.05 * Math.sin(t * 2);
        screenIntensity = 1 + 0.2 * Math.sin(t * 2.4);
        break;
      }
      case "coding": {
        // braços alternando (digitando) + monitor mais vivo.
        armLeftRot = ARM_BASE_ROTATION + 0.16 * Math.sin(t * 9);
        armRightRot = ARM_BASE_ROTATION + 0.16 * Math.sin(t * 9 + Math.PI);
        screenIntensity = 1.25 + 0.35 * Math.sin(t * 6);
        torsoScaleY = 1 + 0.01 * Math.sin(t * 2);
        headBob = 0;
        break;
      }
      case "waiting_approval": {
        // indicador flutuante pulsando acima do avatar (chama atenção para aprovar).
        indicatorVisible = true;
        indicatorScale = 1 + 0.18 * Math.sin(t * 4);
        indicatorBob = 0.09 * Math.sin(t * 2.2);
        indicatorSpin = delta * 2.2;
        screenIntensity = 0.9 + 0.2 * Math.sin(t * 3);
        break;
      }
      case "blocked":
      case "error": {
        // alerta discreto pulsando (tela + indicador pequeno).
        const alert = 0.5 + 0.5 * Math.sin(t * (agent.state === "error" ? 3.4 : 2.2));
        screenIntensity = 0.5 + 0.5 * alert;
        indicatorVisible = true;
        indicatorScale = 0.55 + 0.1 * alert;
        indicatorBob = 0.04 * alert;
        break;
      }
      case "handoff": {
        // destaque momentâneo na estação.
        stationPop = 1 + 0.025 * Math.abs(Math.sin(t * 5));
        screenIntensity = 1.5;
        ringPulse = 1.12;
        break;
      }
      case "idle":
      default:
        break; // respiração suave já é o default
    }

    // Inclinação leve do tronco+cabeça quando pensando (aplicada juntos).
    const tilt = agent.state === "thinking" ? 0.06 * Math.sin(t * 1.1) : 0;
    station.rotation.z = tilt;

    // Aplicação (somente mutações em refs/escalares).
    station.scale.setScalar(stationPop);
    torso.scale.y = torsoScaleY;
    head.position.y = headBob;
    armLeft.rotation.x = armLeftRot;
    armRight.rotation.x = armRightRot;
    screenMat.emissiveIntensity = screenIntensity;

    halo.visible = haloVisible;
    if (haloVisible) {
      halo.rotation.y += haloSpin;
      halo.position.y = 1.92 + haloBob;
    }

    indicator.visible = indicatorVisible;
    if (indicatorVisible) {
      indicator.position.y = 2.06 + indicatorBob;
      indicator.rotation.y += indicatorSpin;
      indicator.scale.setScalar(indicatorScale);
    }

    ring.scale.setScalar(ringBase * ringPulse);
    ringMat.opacity = ringOpacity;
  });

  const handlePointerOver = (event: { stopPropagation: () => void }) => {
    event.stopPropagation();
    setHovered(true);
    document.body.style.cursor = "pointer";
  };
  const handlePointerOut = () => {
    setHovered(false);
    document.body.style.cursor = "";
  };
  const handleClick = (event: { stopPropagation: () => void }) => {
    event.stopPropagation();
    onSelectAgent(agent.id);
  };

  const badgeBackground = `${visual.color}1f`;
  const missingConfig = !agent.providerId || !agent.modelId;

  return (
    <group position={[position[0], agent.deskPosition.y, position[1]]}>
      <group
        ref={stationRef}
        onClick={handleClick}
        onPointerOver={handlePointerOver}
        onPointerOut={handlePointerOut}
      >
        {/* Anel de seleção/hover no piso */}
        <mesh ref={ringRef} rotation-x={-Math.PI / 2} position-y={0.02}>
          <ringGeometry args={[0.78, 0.92, 40]} />
          <meshBasicMaterial
            ref={ringMatRef}
            color={selected ? "#e2e8f0" : visual.color}
            transparent
            opacity={0.35}
            depthWrite={false}
          />
        </mesh>

        {/* Mesa */}
        <mesh position={[0, 0.78, 0]}>
          <boxGeometry args={[1.7, 0.09, 0.95]} />
          <meshStandardMaterial color="#3f4a5f" flatShading />
        </mesh>
        {([[-0.78, -0.4], [0.78, -0.4], [-0.78, 0.4], [0.78, 0.4]] as const).map(([lx, lz], index) => (
          <mesh key={index} position={[lx, 0.39, lz]}>
            <boxGeometry args={[0.09, 0.78, 0.09]} />
            <meshStandardMaterial color="#2c3648" flatShading />
          </mesh>
        ))}

        {/* Monitor: tela emissiva na cor do estado (voltada para a câmera) */}
        <mesh position={[0, 0.9, -0.18]}>
          <cylinderGeometry args={[0.04, 0.06, 0.16, 6]} />
          <meshStandardMaterial color="#1e293b" flatShading />
        </mesh>
        <mesh position={[0, 1.14, -0.18]}>
          <boxGeometry args={[0.66, 0.44, 0.05]} />
          <meshStandardMaterial color="#0f172a" flatShading />
        </mesh>
        <mesh position={[0, 1.14, -0.145]}>
          <boxGeometry args={[0.58, 0.36, 0.02]} />
          <meshStandardMaterial
            ref={screenMatRef}
            color="#0b1220"
            emissive={enabled ? visual.emissive : "#1e293b"}
            emissiveIntensity={0.9}
            toneMapped={false}
          />
        </mesh>

        {/* Teclado */}
        <mesh position={[0, 0.845, 0.22]}>
          <boxGeometry args={[0.52, 0.03, 0.2]} />
          <meshStandardMaterial color="#1e293b" flatShading />
        </mesh>

        {/* Cadeira */}
        <mesh position={[0, 0.55, -0.78]}>
          <boxGeometry args={[0.52, 0.09, 0.5]} />
          <meshStandardMaterial color="#334155" flatShading />
        </mesh>
        <mesh position={[0, 0.92, -1.0]}>
          <boxGeometry args={[0.52, 0.62, 0.08]} />
          <meshStandardMaterial color="#334155" flatShading />
        </mesh>
        <mesh position={[0, 0.28, -0.78]}>
          <cylinderGeometry args={[0.045, 0.045, 0.5, 6]} />
          <meshStandardMaterial color="#1e293b" flatShading />
        </mesh>
        <mesh position={[0, 0.03, -0.78]}>
          <cylinderGeometry args={[0.24, 0.26, 0.05, 8]} />
          <meshStandardMaterial color="#1e293b" flatShading />
        </mesh>

        {/* Avatar estilizado (tronco + cabeça + braços) */}
        <group ref={torsoRef}>
          <mesh position={[0, 0.98, -0.74]}>
            <boxGeometry args={[0.42, 0.56, 0.26]} />
            <meshStandardMaterial
              color={enabled ? "#5b6b8c" : "#3a4356"}
              flatShading
              transparent
              opacity={enabled ? 1 : 0.6}
            />
          </mesh>
        </group>
        <group ref={headRef}>
          <mesh position={[0, 1.47, -0.74]}>
            <boxGeometry args={[0.3, 0.3, 0.3]} />
            <meshStandardMaterial
              color={enabled ? "#d9b48f" : "#6b7280"}
              flatShading
              transparent
              opacity={enabled ? 1 : 0.6}
            />
          </mesh>
        </group>
        <group ref={armLeftRef} position={[-0.27, 1.18, -0.74]} rotation-x={ARM_BASE_ROTATION}>
          <mesh position={[0, -0.22, 0]}>
            <boxGeometry args={[0.11, 0.44, 0.11]} />
            <meshStandardMaterial
              color={enabled ? "#5b6b8c" : "#3a4356"}
              flatShading
              transparent
              opacity={enabled ? 1 : 0.6}
            />
          </mesh>
        </group>
        <group ref={armRightRef} position={[0.27, 1.18, -0.74]} rotation-x={ARM_BASE_ROTATION}>
          <mesh position={[0, -0.22, 0]}>
            <boxGeometry args={[0.11, 0.44, 0.11]} />
            <meshStandardMaterial
              color={enabled ? "#5b6b8c" : "#3a4356"}
              flatShading
              transparent
              opacity={enabled ? 1 : 0.6}
            />
          </mesh>
        </group>

        {/* Anel flutuante do estado "thinking" */}
        <group ref={haloRef} position={[0, 1.92, -0.74]} visible={false}>
          <mesh rotation-x={-Math.PI / 2 + 0.22}>
            <ringGeometry args={[0.26, 0.33, 24]} />
            <meshBasicMaterial color={visual.color} transparent opacity={0.8} toneMapped={false} />
          </mesh>
        </group>

        {/* Indicador flutuante (aprovação/bloqueio/erro) */}
        <mesh ref={indicatorRef} position={[0, 2.06, -0.74]} visible={false}>
          <octahedronGeometry args={[0.15, 0]} />
          <meshStandardMaterial
            color={visual.color}
            emissive={visual.emissive}
            emissiveIntensity={1.4}
            toneMapped={false}
            flatShading
          />
        </mesh>
      </group>

      {/* Rótulo compacto flutuante (Html leve, sem poluir a tela) */}
      <Html
        position={[0, 2.5, -0.4]}
        center
        distanceFactor={12}
        zIndexRange={[30, 10]}
        style={{ pointerEvents: "none" }}
      >
        <div className="pointer-events-none flex select-none flex-col items-center gap-0.5 whitespace-nowrap rounded-md border border-slate-700/70 bg-slate-900/85 px-2 py-1 text-center shadow-lg">
          <p className="text-[11px] font-semibold leading-tight text-slate-100">{agent.name}</p>
          <p className="text-[9px] leading-tight text-slate-400">{agent.roleTitle}</p>
          <span
            className="max-w-[12rem] truncate rounded-full px-1.5 py-px text-[9px] font-medium leading-tight"
            style={{ backgroundColor: badgeBackground, color: visual.color }}
          >
            {visual.label}
          </span>
          {missingConfig && (
            <span className="rounded-full bg-amber-500/15 px-1.5 py-px text-[9px] leading-tight text-amber-300">
              ⚠ sem provider/modelo
            </span>
          )}
        </div>
      </Html>
    </group>
  );
}
