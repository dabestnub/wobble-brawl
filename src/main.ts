import * as THREE from 'three';
import { BotAI } from './ai';
import { Arena, RING_OUT_Y, type BrawlMapId } from './arena';
import type { ParkourCourse } from './parkour';
import { FIXED_DT, PhysicsContext, RAPIER } from './physics';
import {
  RagdollCharacter,
  type RagdollConfig,
  type RagdollInput,
  type SpecialPower,
} from './ragdoll';

/** Minimal synthesized SFX helper (unlocked lazily on first user gesture). */
class SoundFX {
  private ctx: AudioContext | null = null;
  public muted = false;

  public unlock(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    try {
      this.ctx = new AudioContext();
    } catch {
      this.ctx = null;
    }
  }

  private tone(freq: number, endFreq: number, dur: number, vol: number, type: OscillatorType): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), now + dur);
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + dur);
  }

  public hit(intensity: number): void {
    // Crisp meaty thump + mid slap
    this.tone(135 + intensity * 70, 42, 0.14, 0.22 * intensity, 'triangle');
    this.tone(360 + intensity * 180, 110, 0.08, 0.09 * intensity, 'square');
  }

  public ko(): void {
    // Heavy KO sub-bass punch + cartoon dizzy bonk + sparkly rising chime!
    this.tone(155, 34, 0.28, 0.28, 'sine');
    this.tone(420, 115, 0.22, 0.16, 'sawtooth');
    setTimeout(() => this.tone(680, 960, 0.16, 0.1, 'triangle'), 70);
    setTimeout(() => this.tone(1040, 1320, 0.22, 0.08, 'sine'), 145);
  }

  public ringOut(): void {
    this.tone(170, 42, 0.42, 0.24, 'sine');
    this.tone(520, 95, 0.3, 0.14, 'sawtooth');
    setTimeout(() => this.tone(980, 1480, 0.2, 0.1, 'triangle'), 90);
  }

  public jump(): void {
    this.tone(170, 340, 0.11, 0.07, 'sine');
  }

  public headbutt(): void {
    this.tone(240, 95, 0.1, 0.08, 'square');
  }

  public crateBreak(): void {
    this.tone(160, 48, 0.22, 0.15, 'sawtooth');
  }

  public bounce(): void {
    this.tone(190, 620, 0.22, 0.12, 'sine');
  }

  public checkpoint(): void {
    this.tone(520, 780, 0.14, 0.09, 'triangle');
    setTimeout(() => this.tone(780, 1040, 0.16, 0.08, 'sine'), 85);
  }

  public victory(): void {
    const notes = [523, 659, 784, 1047];
    notes.forEach((n, idx) => {
      setTimeout(() => this.tone(n, n * 1.02, 0.22, 0.11, 'triangle'), idx * 95);
    });
  }

  public dodge(): void {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    // Airy bandpass noise whoosh + crisp downward-swept zip
    const len = Math.floor(this.ctx.sampleRate * 0.2);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1600, now);
    filter.frequency.exponentialRampToValueAtTime(420, now + 0.19);
    filter.Q.value = 1.6;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.16, now + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
    src.connect(filter);
    filter.connect(g);
    g.connect(this.ctx.destination);
    src.start(now);
    this.tone(360, 150, 0.15, 0.07, 'sine');
  }

  public perfectDodge(): void {
    // Satisfying sparkling evade chime!
    this.tone(660, 990, 0.14, 0.12, 'triangle');
    setTimeout(() => this.tone(990, 1480, 0.22, 0.1, 'sine'), 45);
  }

  public throwItem(): void {
    // Big weighty heave + airy release zip
    this.tone(190, 82, 0.16, 0.2, 'triangle');
    this.tone(280, 620, 0.14, 0.08, 'sine');
  }
}

type GameMode = 'brawl' | 'parkour';
type TouchAction = 'jump' | 'grab' | 'lift' | 'throw' | 'dodge' | 'headbutt' | 'special';

interface KeyBindings {
  moveForward: string;
  moveBack: string;
  moveLeft: string;
  moveRight: string;
  jump: string;
  lift: string;
  throw: string;
  dodge: string;
  headbutt: string;
  special: string;
  reset: string;
}

type KeyBindingAction = keyof KeyBindings;

const DEFAULT_KEY_BINDINGS: KeyBindings = {
  moveForward: 'KeyW',
  moveBack: 'KeyS',
  moveLeft: 'KeyA',
  moveRight: 'KeyD',
  jump: 'Space',
  lift: 'ShiftLeft',
  throw: 'KeyG',
  dodge: 'KeyF',
  headbutt: 'KeyE',
  special: 'KeyV',
  reset: 'KeyR',
};

const KEY_BINDING_ACTIONS: ReadonlyArray<{ action: KeyBindingAction; label: string }> = [
  { action: 'moveForward', label: 'Move forward' },
  { action: 'moveBack', label: 'Move backward' },
  { action: 'moveLeft', label: 'Move left' },
  { action: 'moveRight', label: 'Move right' },
  { action: 'jump', label: 'Jump' },
  { action: 'lift', label: 'Lift' },
  { action: 'throw', label: 'Throw' },
  { action: 'dodge', label: 'Dodge' },
  { action: 'headbutt', label: 'Headbutt' },
  { action: 'special', label: 'Special' },
  { action: 'reset', label: 'Reset match' },
];

const KEY_BINDINGS_STORAGE_KEY = 'wobble-brawl-keybindings-v1';
const CAMERA_KEY_CODES = ['KeyQ', 'KeyC', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
const RESERVED_KEY_CODES = new Set([...CAMERA_KEY_CODES, 'Escape', 'Tab']);

function isValidKeyBindings(value: unknown): value is KeyBindings {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const codes = KEY_BINDING_ACTIONS.map(({ action }) => record[action]);
  return (
    codes.every(
      (code): code is string =>
        typeof code === 'string' &&
        (/^[A-Za-z][A-Za-z0-9]*$/.test(code) || code === 'Space') &&
        !RESERVED_KEY_CODES.has(code),
    ) &&
    new Set(codes).size === KEY_BINDING_ACTIONS.length
  );
}

function formatKeyCode(code: string): string {
  const labels: Record<string, string> = {
    Space: 'Space',
    ShiftLeft: 'Shift',
    ShiftRight: 'R Shift',
    ControlLeft: 'Ctrl',
    ControlRight: 'R Ctrl',
    AltLeft: 'Alt',
    AltRight: 'R Alt',
    Backspace: 'Backspace',
    Enter: 'Enter',
    NumpadEnter: 'Num Enter',
  };
  if (labels[code]) return labels[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`;
  return code;
}

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
}

function formatOrdinal(n: number): string {
  if (n === 1) return '1ST';
  if (n === 2) return '2ND';
  if (n === 3) return '3RD';
  return `${n}TH`;
}

interface FighterEntry {
  character: RagdollCharacter;
  ai: BotAI | null;
  lastGrabLeft: boolean;
  lastGrabRight: boolean;
}

interface PlayerArchetype {
  id: string;
  name: string;
  primaryColor: number;
  gloveColor: number;
  pantsColor: number;
  accessory: RagdollConfig['accessory'];
  specialPower: SpecialPower;
  powerName: string;
  description: string;
}

const PLAYER_ARCHETYPES: PlayerArchetype[] = [
  {
    id: 'volt',
    name: 'VOLT',
    primaryColor: 0x2563eb,
    gloveColor: 0x1d4ed8,
    pantsColor: 0x1e293b,
    accessory: 'headband',
    specialPower: 'flashDash',
    powerName: 'FLASH DASH',
    description: 'Blast forward in a lightning-fast dash.',
  },
  {
    id: 'archer',
    name: 'ARCHER',
    primaryColor: 0x16a34a,
    gloveColor: 0x166534,
    pantsColor: 0x14532d,
    accessory: 'archer',
    specialPower: 'arrowShot',
    powerName: 'TRICK SHOT',
    description: 'Fire a long-range arrow that KOs the first rival it hits.',
  },
];

interface MenuMapChoice {
  id: string;
  title: string;
  description: string;
  image: string;
}

const BRAWL_MAP_CHOICES: Array<MenuMapChoice & { id: BrawlMapId }> = [
  {
    id: 'rooftop',
    title: 'Rooftop Ring',
    description: 'The classic high-altitude arena, with open edges and scattered crates.',
    image: './images/menu/rooftop.svg',
  },
  {
    id: 'candy',
    title: 'Candy Factory',
    description: 'A sugar-bright floor and a tighter crate cluster make every grab count.',
    image: './images/menu/candy.svg',
  },
  {
    id: 'neon',
    title: 'Neon Night',
    description: 'A cool, dark-lit ring with crates spread to the corners.',
    image: './images/menu/neon.svg',
  },
];

const PARKOUR_MAP_CHOICES: MenuMapChoice[] = [
  {
    id: 'parkour-course',
    title: 'Skyline Sprint',
    description: 'Leap across floating platforms, hit every checkpoint, and race to the finish.',
    image: './images/menu/parkour.svg',
  },
];

const FIGHTER_CONFIGS: RagdollConfig[] = [
  {
    id: 'player',
    name: 'YOU',
    slot: 0,
    isPlayer: true,
    primaryColor: 0x2563eb,
    accentColor: 0xfacc15,
    gloveColor: 0x1d4ed8,
    pantsColor: 0x1e293b,
    accessory: 'headband',
    spawn: { x: 0, y: 0.25, z: 3.2, yaw: 0 },
  },
  {
    id: 'bot1',
    name: 'CHOMPY',
    slot: 1,
    isPlayer: false,
    primaryColor: 0xf43f5e,
    accentColor: 0xfde047,
    gloveColor: 0xbe123c,
    pantsColor: 0x334155,
    accessory: 'visor',
    spawn: { x: -2.8, y: 0.25, z: -2.2, yaw: Math.PI * 0.85 },
  },
  {
    id: 'bot2',
    name: 'BUMPY',
    slot: 2,
    isPlayer: false,
    primaryColor: 0x10b981,
    accentColor: 0xf97316,
    gloveColor: 0x047857,
    pantsColor: 0x1f2937,
    accessory: 'mohawk',
    spawn: { x: 2.8, y: 0.25, z: -2.2, yaw: -Math.PI * 0.85 },
  },
];

function createSkyDome(): THREE.Mesh {
  const geo = new THREE.SphereGeometry(140, 24, 16);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const topCol = new THREE.Color(0x2563eb);
  const midCol = new THREE.Color(0x7dd3fc);
  const lowCol = new THREE.Color(0xfef3c7);
  const c = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const ny = Math.max(-1, Math.min(1, pos.getY(i) / 140));
    if (ny >= 0) {
      c.copy(midCol).lerp(topCol, Math.pow(ny, 0.7));
    } else {
      c.copy(midCol).lerp(lowCol, Math.min(1, Math.pow(-ny, 0.65) * 1.15));
    }
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const mat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  return new THREE.Mesh(geo, mat);
}

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const touchControlsEl = document.getElementById('touch-controls')!;
  const touchStickEl = document.getElementById('touch-stick')!;
  const touchStickKnobEl = document.getElementById('touch-stick-knob')!;
  const hasTouchInput =
    navigator.maxTouchPoints > 0 || window.matchMedia('(pointer: coarse)').matches;
  document.documentElement.classList.toggle('has-touch-input', hasTouchInput);
  const fpsEl = document.getElementById('fps-counter')!;
  const scoresEl = document.getElementById('scores-bar')!;
  const parkourHudEl = document.getElementById('parkour-hud')!;
  const pkTimeEl = document.getElementById('pk-time')!;
  const pkRankEl = document.getElementById('pk-rank')!;
  const pkCpEl = document.getElementById('pk-cp')!;
  const pkBestEl = document.getElementById('pk-best')!;
  const pkTrackEl = document.getElementById('pk-track')!;
  const modeBrawlBtn = document.getElementById('mode-brawl-btn') as HTMLButtonElement;
  const modeParkourBtn = document.getElementById('mode-parkour-btn') as HTMLButtonElement;
  const mainMenuEl = document.getElementById('main-menu')!;
  const menuOpenBtn = document.getElementById('menu-open-btn') as HTMLButtonElement;
  const menuReturnBtn = document.getElementById('menu-return-btn') as HTMLButtonElement;
  const modeCharacterScreenEl = document.getElementById('mode-character-screen')!;
  const mapSelectScreenEl = document.getElementById('map-select-screen')!;
  const modeChoiceCards = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-game-mode]'),
  );
  const characterChoiceCards = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-archetype]'),
  );
  const menuNextBtn = document.getElementById('menu-next-btn') as HTMLButtonElement;
  const mapBackBtn = document.getElementById('map-back-btn') as HTMLButtonElement;
  const mapChoiceGridEl = document.getElementById('map-choice-grid')!;
  const mapSelectionTitleEl = document.getElementById('map-selection-title')!;
  const mapSelectionDescriptionEl = document.getElementById('map-selection-description')!;
  const mapMenuStatusEl = document.getElementById('map-menu-status')!;
  const menuSoundBtn = document.getElementById('menu-sound-btn') as HTMLButtonElement;
  const menuKeybindsBtn = document.getElementById('menu-keybinds-btn') as HTMLButtonElement;
  const menuPlayBtn = document.getElementById('menu-play-btn') as HTMLButtonElement;
  const menuStatusEl = document.getElementById('menu-status')!;
  const cameraSensitivityEl = document.getElementById('camera-sensitivity') as HTMLInputElement;
  const cameraSensitivityValueEl = document.getElementById('camera-sensitivity-value')!;
  const handLeftEl = document.getElementById('hand-left')!;
  const handRightEl = document.getElementById('hand-right')!;
  const liftKeyEl = document.getElementById('lift-key')!;
  const throwKeyEl = document.getElementById('throw-key')!;
  const dodgeKeyEl = document.getElementById('dodge-key')!;
  const headbuttKeyEl = document.getElementById('headbutt-key')!;
  const specialKeyEl = document.getElementById('special-key')!;
  const specialKeyStateEl = document.getElementById('special-key-state')!;
  const specialCooldownEl = document.getElementById('special-cooldown')!;
  const specialCooldownLabelEl = document.getElementById('special-cooldown-label')!;
  const specialCooldownTimeEl = document.getElementById('special-cooldown-time')!;
  const specialCooldownTrackEl = document.getElementById('special-cooldown-track')!;
  const specialCooldownFillEl = document.getElementById('special-cooldown-fill')!;
  const fighterSelectEl = document.getElementById('fighter-select') as HTMLSelectElement;
  const fighterPowerEl = document.getElementById('fighter-power')!;
  const fighterDescriptionEl = document.getElementById('fighter-description')!;
  const bannerContainer = document.getElementById('banner-container')!;
  const ringOutDramaEl = document.getElementById('ringout-drama')!;
  const respawnCountdownEl = document.getElementById('respawn-countdown')!;
  const camResetBtn = document.getElementById('cam-reset-btn') as HTMLButtonElement;
  const keybindsBtn = document.getElementById('keybinds-btn') as HTMLButtonElement;
  const keybindsOverlayEl = document.getElementById('keybinds-overlay')!;
  const keybindsCloseBtn = document.getElementById('keybinds-close') as HTMLButtonElement;
  const keybindsResetBtn = document.getElementById('keybinds-reset') as HTMLButtonElement;
  const keybindsStatusEl = document.getElementById('keybinds-status')!;
  const moveKeycodeEl = document.getElementById('move-keycode')!;
  const jumpKeycodeEl = document.getElementById('jump-keycode')!;
  const liftKeycodeEl = document.getElementById('lift-keycode')!;
  const throwKeycodeEl = document.getElementById('throw-keycode')!;
  const dodgeKeycodeEl = document.getElementById('dodge-keycode')!;
  const headbuttKeycodeEl = document.getElementById('headbutt-keycode')!;
  const specialKeycodeEl = document.getElementById('special-keycode')!;
  const resetKeycodeEl = document.getElementById('reset-keycode')!;
  const muteBtn = document.getElementById('mute-btn') as HTMLButtonElement;
  const iconSoundOn = document.getElementById('icon-sound-on')!;
  const iconSoundOff = document.getElementById('icon-sound-off')!;

  let ringOutDramaTimeout: number | undefined;
  const showRingOutDrama = (): void => {
    if (ringOutDramaTimeout !== undefined) window.clearTimeout(ringOutDramaTimeout);
    ringOutDramaEl.classList.remove('is-active');
    void ringOutDramaEl.offsetWidth;
    ringOutDramaEl.classList.add('is-active');
    ringOutDramaTimeout = window.setTimeout(() => {
      ringOutDramaEl.classList.remove('is-active');
      ringOutDramaTimeout = undefined;
    }, 2500);
  };

  const showBanner = (text: string, variant: 'ko' | 'ringout' | 'reset' | 'dodge'): void => {
    const el = document.createElement('div');
    el.className = `banner ${variant}`;
    el.textContent = text;
    bannerContainer.appendChild(el);
    while (bannerContainer.children.length > 1) {
      bannerContainer.removeChild(bannerContainer.firstChild!);
    }
    window.setTimeout(() => {
      el.remove();
    }, 2120);
  };

  const physics = new PhysicsContext();
  const sfx = new SoundFX();

  // ─── Three.js Scene & Lighting ───
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x93d0fa, 36, 120);
  scene.add(createSkyDome());

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;

  const camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.2, 220);

  // Soft warm sunlight + sky/ground bounce hemisphere light
  const hemi = new THREE.HemisphereLight(0xdff4ff, 0x77718b, 0.82);
  scene.add(hemi);

  const sun = new THREE.DirectionalLight(0xffe4bd, 1.5);
  sun.position.set(12, 22, 10);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 55;
  const sBound = 16;
  sun.shadow.camera.left = -sBound;
  sun.shadow.camera.right = sBound;
  sun.shadow.camera.top = sBound;
  sun.shadow.camera.bottom = -sBound;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.03;
  scene.add(sun);
  scene.add(sun.target);

  const fillLight = new THREE.DirectionalLight(0x9cc9ff, 0.48);
  fillLight.position.set(-11, 8, 8);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0xffbd8a, 0.38);
  rimLight.position.set(-14, 10, -14);
  scene.add(rimLight);

  // ─── Fighters Registry ───
  const fighters: FighterEntry[] = [];
  const fighterMap = new Map<string, RagdollCharacter>();

  const releaseAllGrabsForBody = (bodyHandle: number): void => {
    for (const f of fighters) {
      f.character.releaseGrabsTargeting(bodyHandle);
    }
  };

  // ─── Arena & Parkour Course ───
  let hitStopTimer = 0;
  let ringOutSlowMoTimer = 0;
  let camShake = 0;
  let camFovKick = 0;
  let camRoll = 0;
  const triggerImpactJuice = (shake: number, hitStop = 0, fovKick = 0): void => {
    camShake = Math.min(1.0, camShake + shake);
    camFovKick = Math.min(6.0, camFovKick + fovKick);
    camRoll = THREE.MathUtils.clamp(
      camRoll + (Math.random() < 0.5 ? -1 : 1) * Math.min(shake * 0.025, 0.018),
      -0.035,
      0.035,
    );
    hitStopTimer = Math.max(hitStopTimer, hitStop);
  };

  const arena = new Arena(scene, physics, {
    onBodyRemoved: releaseAllGrabsForBody,
    onCrateBreak: (pos) => {
      sfx.crateBreak();
      triggerImpactJuice(0.28, 0.025, 1.2);
      spawnShockwave(pos, 0xfde68a, 1.9, 0.28);
    },
  });

  let parkour: ParkourCourse | null = null;
  let parkourLoadPromise: Promise<ParkourCourse> | null = null;
  const ensureParkour = (): Promise<ParkourCourse> => {
    if (parkour) return Promise.resolve(parkour);
    if (!parkourLoadPromise) {
      parkourLoadPromise = import('./parkour')
        .then(({ ParkourCourse: ParkourCourseClass }) => {
          const course = new ParkourCourseClass(scene, physics, {
            onCheckpoint: (racer, idx, total) => {
              if (racer.isPlayer) {
                sfx.checkpoint();
                showBanner(`CHECKPOINT ${idx}/${total}`, 'reset');
              }
            },
            onBounce: (_racer, pos) => {
              sfx.bounce();
              spawnBurst(pos, 0x34d399, 10, 4.2, -2.5, 0.9);
            },
            onFinish: (racer, timeSec, place, isNewBest) => {
              if (racer.isPlayer) {
                sfx.victory();
                showBanner(
                  isNewBest
                    ? `${formatOrdinal(place)} · ${formatTime(timeSec)} — BEST!`
                    : `${formatOrdinal(place)} · ${formatTime(timeSec)}`,
                  'ko',
                );
              } else {
                sfx.checkpoint();
                showBanner(`${racer.name} FINISHED ${formatOrdinal(place)}!`, 'reset');
              }
            },
            onFallReset: (racer) => {
              if (racer.isPlayer) sfx.ringOut();
            },
          });
          course.registerRacers(fighters.map((f) => f.character));
          parkour = course;
          return course;
        })
        .catch((error: unknown) => {
          parkourLoadPromise = null;
          throw error;
        });
    }
    return parkourLoadPromise;
  };
  const getParkour = (): ParkourCourse => {
    if (!parkour) throw new Error('Parkour mode is active before its course has loaded.');
    return parkour;
  };

  let mode: GameMode = 'brawl';
  let selectedMenuMode: GameMode = mode;
  let selectedMenuCharacter = 'volt';
  let selectedBrawlMap: BrawlMapId = arena.mapId;
  let selectedMapId: string = selectedBrawlMap;
  let hasStartedGame = false;

  // ─── Lightweight burst FX (jump dust, landing puffs, hit sparks) ───
  interface BurstParticle {
    mesh: THREE.Mesh;
    batch: { material: THREE.MeshBasicMaterial; remaining: number };
    vel: THREE.Vector3;
    age: number;
    maxAge: number;
    startScale: number;
    gravity: number;
  }
  const burstParticles: BurstParticle[] = [];
  const burstGeo = new THREE.IcosahedronGeometry(0.11, 0);
  interface DustParticle {
    mesh: THREE.Mesh;
    batch: { material: THREE.MeshBasicMaterial; remaining: number };
    velocity: THREE.Vector3;
    age: number;
    maxAge: number;
    startScale: number;
  }
  const dustParticles: DustParticle[] = [];
  const dustGeo = new THREE.SphereGeometry(0.16, 10, 8);
  const spawnDust = (pos: THREE.Vector3, intensity: number): void => {
    const count = Math.round(2 + intensity * 3);
    const batch = {
      material: new THREE.MeshBasicMaterial({
        color: 0xe9d6b7,
        transparent: true,
        opacity: 0.28,
        depthWrite: false,
      }),
      remaining: count,
    };
    const maxAge = 0.36 + intensity * 0.16;
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(dustGeo, batch.material);
      mesh.position.set(
        pos.x + (Math.random() - 0.5) * 0.24,
        pos.y + Math.random() * 0.08,
        pos.z + (Math.random() - 0.5) * 0.24,
      );
      mesh.scale.set(0.8, 0.5, 0.8);
      scene.add(mesh);
      dustParticles.push({
        mesh,
        batch,
        velocity: new THREE.Vector3(
          (Math.random() - 0.5) * intensity * 1.1,
          0.25 + Math.random() * intensity * 0.45,
          (Math.random() - 0.5) * intensity * 1.1,
        ),
        age: 0,
        maxAge,
        startScale: 0.42 + Math.random() * 0.4 + intensity * 0.22,
      });
    }
  };
  const spawnBurst = (
    pos: THREE.Vector3,
    color: number,
    count: number,
    speed: number,
    gravity = -4.0,
    startScale = 0.85,
    maxLifetime = 0.5,
  ): void => {
    if (count <= 0) return;
    const batch = {
      material: new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9 }),
      remaining: count,
    };
    const maxAge = maxLifetime * (0.56 + Math.random() * 0.44);
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(burstGeo, batch.material);
      mesh.position.copy(pos);
      scene.add(mesh);
      const a = Math.random() * Math.PI * 2;
      const spd = speed * (0.45 + Math.random() * 0.75);
      burstParticles.push({
        mesh,
        batch,
        vel: new THREE.Vector3(Math.cos(a) * spd, speed * (0.3 + Math.random() * 0.75), Math.sin(a) * spd),
        age: 0,
        maxAge,
        startScale: startScale * (0.7 + Math.random() * 0.65),
        gravity,
      });
    }
  };

  // Expanding shockwave rings for meaty KO / hard hit / dodge punches
  interface ShockwaveRing {
    mesh: THREE.Mesh;
    age: number;
    maxAge: number;
    maxScale: number;
  }
  const shockwaves: ShockwaveRing[] = [];
  const shockGeo = new THREE.TorusGeometry(0.45, 0.065, 6, 24);
  const spawnShockwave = (pos: THREE.Vector3, color: number, maxScale = 3.2, maxAge = 0.34): void => {
    const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95 });
    const mesh = new THREE.Mesh(shockGeo, mat);
    mesh.position.copy(pos);
    mesh.lookAt(camera.position);
    scene.add(mesh);
    shockwaves.push({ mesh, age: 0, maxAge, maxScale });
  };

  // Translucent cyan ghost afterimages trailing behind dodging fighters!
  interface Afterimage {
    group: THREE.Group;
    mats: THREE.MeshBasicMaterial[];
    age: number;
    maxAge: number;
  }
  const afterimages: Afterimage[] = [];
  const aiTorsoGeo = new THREE.BoxGeometry(0.48, 0.46, 0.32);
  const aiHeadGeo = new THREE.IcosahedronGeometry(0.24, 1);
  const aiHipGeo = new THREE.BoxGeometry(0.42, 0.24, 0.28);
  const spawnAfterimage = (char: RagdollCharacter): void => {
    const g = new THREE.Group();
    const tint = char.isPlayer ? 0x38bdf8 : char.config.primaryColor;
    const mat = new THREE.MeshBasicMaterial({
      color: tint,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    const addClone = (geo: THREE.BufferGeometry, body: RAPIER.RigidBody) => {
      const m = new THREE.Mesh(geo, mat);
      const t = body.translation();
      const r = body.rotation();
      m.position.set(t.x, t.y, t.z);
      m.quaternion.set(r.x, r.y, r.z, r.w);
      g.add(m);
    };
    addClone(aiTorsoGeo, char.torso);
    addClone(aiHeadGeo, char.head);
    addClone(aiHipGeo, char.pelvis);
    scene.add(g);
    afterimages.push({ group: g, mats: [mat], age: 0, maxAge: 0.22 });
  };

  interface SpecialVisual {
    group: THREE.Group;
    materials: Array<{ material: THREE.Material; opacity: number }>;
    age: number;
    maxAge: number;
    update?: (progress: number) => void;
  }
  const specialVisuals: SpecialVisual[] = [];
  const addSpecialVisual = (
    group: THREE.Group,
    materials: Array<{ material: THREE.Material; opacity: number }>,
    maxAge: number,
    update?: (progress: number) => void,
  ): void => {
    scene.add(group);
    specialVisuals.push({ group, materials, age: 0, maxAge, update });
  };
  type RingOutCaption = 'SPLAT' | 'BOOM';
  const ringOutCaptionTextures: Partial<Record<RingOutCaption, THREE.CanvasTexture>> = {};
  const getRingOutCaptionTexture = (caption: RingOutCaption): THREE.CanvasTexture => {
    const cachedTexture = ringOutCaptionTextures[caption];
    if (cachedTexture) return cachedTexture;

    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 256;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create the ring-out caption texture.');

    const fontFamily = window.getComputedStyle(document.body).fontFamily;
    context.font = `1000 180px ${fontFamily}`;
    const maxTextWidth = canvas.width - 100;
    const measuredWidth = context.measureText(caption).width;
    if (measuredWidth > maxTextWidth) {
      context.font = `1000 ${180 * (maxTextWidth / measuredWidth)}px ${fontFamily}`;
    }
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.lineJoin = 'round';
    context.lineWidth = 30;
    context.strokeStyle = '#463b76';
    context.strokeText(caption, canvas.width / 2, 128);
    context.fillStyle = '#fff3a6';
    context.fillText(caption, canvas.width / 2, 128);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    ringOutCaptionTextures[caption] = texture;
    return texture;
  };
  const spawnRingOutCaption = (pos: THREE.Vector3): void => {
    const caption: RingOutCaption = Math.random() < 0.5 ? 'SPLAT' : 'BOOM';
    const material = new THREE.SpriteMaterial({
      map: getRingOutCaptionTexture(caption),
      transparent: true,
      opacity: 0.98,
      depthTest: true,
      depthWrite: false,
      toneMapped: false,
    });
    const sprite = new THREE.Sprite(material);
    const group = new THREE.Group();
    group.position.copy(pos);
    group.add(sprite);
    const maxAge = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1.2 : 2.5;
    addSpecialVisual(
      group,
      [{ material, opacity: material.opacity }],
      maxAge,
      (progress) => {
        const pop = progress < 0.12
          ? progress / 0.12 * 1.35
          : progress < 0.22
            ? 1.35 - ((progress - 0.12) / 0.1) * 0.35
            : 1;
        sprite.scale.set(4.2 * pop, 1.05 * pop, 1);
        group.position.set(pos.x, pos.y + 0.2 + progress * 0.95, pos.z);
      },
    );
  };
  const spawnRingOutExplosion = (pos: THREE.Vector3, color: number): void => {
    spawnShockwave(pos, color, 8.8, 0.88);
    spawnShockwave(pos, 0xffffff, 6.4, 0.74);
    spawnShockwave(pos, 0xffc857, 4.5, 0.62);
    spawnShockwave(pos, 0xf472b6, 3.2, 0.56);
    spawnBurst(pos, color, 50, 9.0, -12, 1.45, 1.05);
    spawnBurst(pos, 0xffffff, 28, 8.0, -8, 1.1, 0.95);
    spawnBurst(pos, 0xffc857, 24, 6.8, -4, 0.9, 0.85);
    spawnBurst(pos, 0xf472b6, 32, 8.5, -5, 1.2, 1.1);

    const spikeCount = 8 + Math.floor(Math.random() * 5);
    const vertexCount = spikeCount * 2;
    const angleStep = (Math.PI * 2) / vertexCount;
    const burstShape = new THREE.Shape();
    for (let i = 0; i < vertexCount; i++) {
      const angle = -Math.PI / 2 + i * angleStep + (Math.random() - 0.5) * angleStep * 0.28;
      const radius = i % 2 === 0 ? 0.62 + Math.random() * 0.58 : 0.16 + Math.random() * 0.42;
      const x = Math.cos(angle) * radius;
      const y = Math.sin(angle) * radius;
      if (i === 0) burstShape.moveTo(x, y);
      else burstShape.lineTo(x, y);
    }
    burstShape.closePath();

    const group = new THREE.Group();
    group.position.copy(pos);
    group.lookAt(camera.position);
    const burstMaterial = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    const whiteMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    const goldMaterial = new THREE.MeshBasicMaterial({
      color: 0xffc857,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
    });
    const burst = new THREE.Mesh(new THREE.ShapeGeometry(burstShape), burstMaterial);
    const flash = new THREE.Mesh(new THREE.SphereGeometry(0.5, 20, 16), whiteMaterial);
    const halo = new THREE.Mesh(new THREE.TorusGeometry(0.8, 0.06, 8, 48), goldMaterial);
    burst.position.z = -0.08;
    group.add(burst, halo, flash);

    addSpecialVisual(
      group,
      [
        { material: burstMaterial, opacity: burstMaterial.opacity },
        { material: whiteMaterial, opacity: whiteMaterial.opacity },
        { material: goldMaterial, opacity: goldMaterial.opacity },
      ],
      0.98,
      (progress) => {
        burst.scale.setScalar(0.12 + progress * 8.0);
        halo.scale.setScalar(0.25 + progress * 7.2);
        flash.scale.setScalar(0.18 + 3.2 * Math.exp(-progress * 8));
        group.rotation.z = progress * 0.45;
      },
    );
  };
  const spawnLightningArcs = (fighter: RagdollCharacter, trail = false): void => {
    const torso = fighter.torso.translation();
    const velocity = fighter.getVelocity();
    const speed = Math.hypot(velocity.x, velocity.z);
    const direction = new THREE.Vector3(
      speed > 0.1 ? velocity.x / speed : -Math.sin(fighter.facingYaw),
      0,
      speed > 0.1 ? velocity.z / speed : -Math.cos(fighter.facingYaw),
    );
    const side = new THREE.Vector3(-direction.z, 0, direction.x);
    const group = new THREE.Group();
    const outer = new THREE.MeshBasicMaterial({
      color: 0x22d3ee,
      transparent: true,
      opacity: trail ? 0.58 : 0.8,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const core = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const materials = [{ material: outer, opacity: outer.opacity }, { material: core, opacity: core.opacity }];
    const boltCount = trail ? 5 : 14;
    for (let i = 0; i < boltCount; i++) {
      const start = new THREE.Vector3(
        torso.x + side.x * (Math.random() - 0.5) * 0.9,
        torso.y + (Math.random() - 0.5) * 1.0,
        torso.z + side.z * (Math.random() - 0.5) * 0.9,
      );
      const length = trail ? 2.2 + Math.random() * 1.1 : 3.2 + Math.random() * 2.4;
      const points = [start];
      for (let segment = 1; segment <= 5; segment++) {
        const progress = segment / 5;
        points.push(start.clone()
          .addScaledVector(direction, -length * progress)
          .addScaledVector(side, (Math.random() - 0.5) * (trail ? 0.8 : 1.5))
          .add(new THREE.Vector3(
            0,
            Math.sin(progress * Math.PI) * (Math.random() - 0.5) * 1.5,
            0,
          )));
      }
      const curve = new THREE.CatmullRomCurve3(points);
      const outerBolt = new THREE.Mesh(
        new THREE.TubeGeometry(curve, 20, trail ? 0.035 : 0.065, 5, false),
        outer,
      );
      const coreBolt = new THREE.Mesh(
        new THREE.TubeGeometry(curve, 20, trail ? 0.014 : 0.026, 5, false),
        core,
      );
      outerBolt.frustumCulled = false;
      coreBolt.frustumCulled = false;
      group.add(outerBolt, coreBolt);
    }
    let ring: THREE.Mesh | undefined;
    let flash: THREE.Mesh | undefined;
    if (!trail) {
      const ringMaterial = new THREE.MeshBasicMaterial({
        color: 0x67e8f9,
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      ring = new THREE.Mesh(new THREE.TorusGeometry(1, 0.045, 8, 48), ringMaterial);
      ring.rotation.x = Math.PI / 2;
      ring.position.set(torso.x, torso.y - 0.72, torso.z);
      group.add(ring);
      materials.push({ material: ringMaterial, opacity: ringMaterial.opacity });

      const flashMaterial = new THREE.MeshBasicMaterial({
        color: 0x67e8f9,
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      flash = new THREE.Mesh(new THREE.SphereGeometry(0.55, 12, 10), flashMaterial);
      flash.position.set(torso.x, torso.y, torso.z);
      group.add(flash);
      materials.push({ material: flashMaterial, opacity: flashMaterial.opacity });
    }
    const maxAge = trail ? 0.26 : 0.58;
    addSpecialVisual(group, materials, maxAge, (progress) => {
      if (ring) ring.scale.setScalar(0.35 + progress * 4.2);
      if (flash) flash.scale.setScalar(1.3 - progress * 0.85);
    });
  };
  const spawnArrowCharge = (fighter: RagdollCharacter): void => {
    const torso = fighter.torso.translation();
    const forward = new THREE.Vector3(-Math.sin(fighter.facingYaw), 0, -Math.cos(fighter.facingYaw));
    const origin = new THREE.Vector3(torso.x, torso.y + 0.16, torso.z).addScaledVector(forward, 0.78);
    const group = new THREE.Group();
    const glowMaterial = new THREE.MeshBasicMaterial({
      color: 0xfde68a,
      transparent: true,
      opacity: 0.8,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const sparkMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const glow = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 8), glowMaterial);
    glow.position.copy(origin);
    group.add(glow);
    const sparks: THREE.Mesh[] = [];
    for (let i = 0; i < 6; i++) {
      const spark = new THREE.Mesh(new THREE.SphereGeometry(0.045, 6, 6), sparkMaterial);
      spark.position.copy(origin);
      group.add(spark);
      sparks.push(spark);
    }
    addSpecialVisual(
      group,
      [
        { material: glowMaterial, opacity: glowMaterial.opacity },
        { material: sparkMaterial, opacity: sparkMaterial.opacity },
      ],
      0.24,
      (progress) => {
        glow.scale.setScalar(0.65 + progress * 2.2);
        sparks.forEach((spark, i) => {
          const angle = (i / sparks.length) * Math.PI * 2 + progress * Math.PI * 3;
          const radius = 0.12 + progress * 0.22;
          spark.position.set(
            origin.x + Math.cos(angle) * radius,
            origin.y + Math.sin(angle) * radius,
            origin.z + Math.sin(angle * 2) * radius * 0.65,
          );
        });
      },
    );
  };
  const spawnArrowTrail = (start: THREE.Vector3, end: THREE.Vector3): void => {
    const direction = end.clone().sub(start);
    const distance = Math.max(0.25, direction.length());
    direction.normalize();
    const group = new THREE.Group();
    group.position.copy(start);
    group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);

    const glowMaterial = new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.46,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const shaftMaterial = new THREE.MeshBasicMaterial({
      color: 0xfef3c7,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const arrowMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const outerTrail = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 1, 8), glowMaterial);
    const coreTrail = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 1, 6), shaftMaterial);
    const arrow = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.78, 6), shaftMaterial);
    shaft.position.y = -0.05;
    const head = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.36, 6), arrowMaterial);
    head.position.y = 0.48;
    const fletching = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.1, 0.035), glowMaterial);
    fletching.position.set(0, -0.39, 0);
    arrow.add(shaft, head, fletching);
    group.add(outerTrail, coreTrail, arrow);

    addSpecialVisual(
      group,
      [
        { material: glowMaterial, opacity: glowMaterial.opacity },
        { material: shaftMaterial, opacity: shaftMaterial.opacity },
        { material: arrowMaterial, opacity: arrowMaterial.opacity },
      ],
      0.52,
      (progress) => {
        const travel = Math.min(1, progress / 0.52);
        const trailLength = Math.max(0.02, distance * travel);
        outerTrail.scale.y = trailLength;
        coreTrail.scale.y = trailLength;
        outerTrail.position.y = trailLength * 0.5;
        coreTrail.position.y = trailLength * 0.5;
        arrow.position.y = trailLength;
      },
    );
  };

  // ─── Create Player + 2 AI Bots ───
  for (const cfg of FIGHTER_CONFIGS) {
    const ragdoll = new RagdollCharacter(scene, physics, cfg, {
      onKO: (victim) => {
        sfx.ko();
        const hp = victim.head.translation();
        const impactPos = new THREE.Vector3(hp.x, hp.y + 0.1, hp.z);
        // Satisfying KO punch: brief hit-stop + camera shake + FOV pop + shockwave ring + dual bursts!
        triggerImpactJuice(0.75, 0.075, 4.2);
        spawnShockwave(impactPos, 0xfde047, 3.6, 0.38);
        spawnShockwave(impactPos, 0xffffff, 2.2, 0.24);
        spawnBurst(impactPos, 0xfde047, 16, 5.8, -3.5, 1.25);
        spawnBurst(impactPos, 0xffffff, 8, 4.4, -2.0, 0.9);
      },
      onGrab: (grabber, targetOwnerId) => {
        if (targetOwnerId && targetOwnerId !== grabber.id) {
          fighterMap.get(targetOwnerId)?.markAttacker(grabber.id);
        }
      },
      onLiftOwner: (lifter, targetOwnerId, dt) => {
        const victim = fighterMap.get(targetOwnerId);
        if (!victim || victim.isOut || !lifter.grounded) return;
        victim.markAttacker(lifter.id);
        const mult = victim.koTimer > 0 ? 1.0 : 0.6;
        const maxLiftY = Math.min(lifter.torso.translation().y + 0.85, 2.25);
        const vy = victim.torso.linvel().y;
        const heightErr = Math.max(-0.8, Math.min(0.9, maxLiftY - victim.torso.translation().y));
        const hoistY = Math.max(-60, Math.min(310, (245 + heightErr * 175 - vy * 85) * mult));
        victim.torso.applyImpulse({ x: 0, y: hoistY * 0.6 * dt, z: 0 }, true);
        victim.pelvis.applyImpulse({ x: 0, y: hoistY * 0.4 * dt, z: 0 }, true);
        if (hoistY > 0) {
          lifter.pelvis.applyImpulse({ x: 0, y: -hoistY * 0.42 * dt, z: 0 }, true);
        }
      },
      onHit: (pos, intensity) => {
        sfx.hit(intensity);
        triggerImpactJuice(0.24 * intensity, 0.02 * intensity, 1.4 * intensity);
        spawnShockwave(pos, 0xffffff, 1.5 + intensity * 0.8, 0.2);
        spawnBurst(pos, 0xffffff, 9, 4.2 * intensity + 1.5, -2.5, 0.85);
      },
      onJump: (pos) => {
        sfx.jump();
        spawnDust(new THREE.Vector3(pos.x, pos.y - 0.58, pos.z), 0.7);
        spawnBurst(new THREE.Vector3(pos.x, pos.y - 0.58, pos.z), 0xf8fafc, 5, 2.2, 0.4, 0.95);
      },
      onLand: (pos, intensity) => {
        const feet = new THREE.Vector3(pos.x, pos.y - 0.58, pos.z);
        spawnDust(feet, intensity);
        spawnBurst(feet, 0xf8e8c8, Math.round(3 + intensity * 2), 1.25 * intensity, -2.5, 0.68, 0.48);
      },
      onFootstep: (pos, intensity) => {
        if (intensity > 0.52) {
          spawnDust(new THREE.Vector3(pos.x, pos.y - 0.58, pos.z), intensity * 0.65);
        }
      },
      onHeadbutt: () => sfx.headbutt(),
      onDodge: (dodger, dir) => {
        // Shake off any opponent hands grabbing onto the dodger!
        for (const handle of dodger.getAllBodyHandles()) {
          releaseAllGrabsForBody(handle);
        }
        sfx.dodge();
        const p = dodger.pelvis.translation();
        const feetPos = new THREE.Vector3(p.x - dir.x * 0.35, p.y - 0.6, p.z - dir.z * 0.35);
        spawnShockwave(feetPos, 0xe0f2fe, 1.55, 0.2);
        spawnBurst(feetPos, 0xe0f2fe, 7, 3.2, 0.35, 0.85);
        if (dodger.isPlayer) {
          triggerImpactJuice(0.12, 0, 1.9);
        }
      },
      onDodgeTrail: (dodger) => {
        spawnAfterimage(dodger);
        if (dodger.specialDashTimer > 0) {
          spawnLightningArcs(dodger, true);
        }
      },
      onPerfectDodge: (dodger, pos) => {
        sfx.perfectDodge();
        triggerImpactJuice(0.28, 0.038, 2.8);
        spawnShockwave(pos, 0x38bdf8, 2.8, 0.32);
        spawnBurst(pos, 0x7dd3fc, 12, 4.8, -1.5, 0.95);
        if (dodger.isPlayer) {
          showBanner('DODGED!', 'dodge');
        }
      },
      onSpecialWindup: (fighter, power) => {
        if (fighter.isPlayer && power === 'arrowShot') {
          spawnArrowCharge(fighter);
        }
      },
      onSpecial: (fighter, power) => {
        if (power === 'flashDash') {
          spawnLightningArcs(fighter);
          const pos = fighter.getPosition();
          spawnShockwave(new THREE.Vector3(pos.x, pos.y - 0.62, pos.z), 0x67e8f9, 5.2, 0.42);
          spawnBurst(new THREE.Vector3(pos.x, pos.y, pos.z), 0x67e8f9, 24, 8.5, 0.2, 1.45);
          spawnBurst(new THREE.Vector3(pos.x, pos.y, pos.z), 0xffffff, 12, 6.2, -0.8, 1.0);
          sfx.hit(1.15);
          triggerImpactJuice(0.5, 0.06, 5.2);
          return;
        }

        const facing = new THREE.Vector3(-Math.sin(fighter.facingYaw), 0, -Math.cos(fighter.facingYaw));
        const head = fighter.head.translation();
        const origin = new THREE.Vector3(head.x, head.y, head.z).addScaledVector(facing, 0.32);
        const ray = new RAPIER.Ray(
          { x: origin.x, y: origin.y, z: origin.z },
          { x: facing.x, y: facing.y, z: facing.z },
        );
        const range = 22;
        const hit = physics.world.castRayAndGetNormal(
          ray,
          range,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          (collider) => {
            if (collider.isSensor()) return false;
            return physics.getColliderMeta(collider.handle)?.ownerId !== fighter.id;
          },
        );
        const end = hit
          ? origin.clone().addScaledVector(facing, hit.timeOfImpact)
          : origin.clone().addScaledVector(facing, range);
        spawnArrowTrail(origin, end);
        spawnBurst(origin, 0xfde68a, 10, 4.2, 0.3, 0.8);

        if (hit) {
          const meta = physics.getColliderMeta(hit.collider.handle);
          const victim = meta?.ownerId ? fighterMap.get(meta.ownerId) : undefined;
          if (victim && !victim.isOut) {
            victim.triggerKO(3.0, fighter.id, facing);
            spawnShockwave(end, 0xfde68a, 3.2, 0.32);
            spawnBurst(end, 0xffffff, 14, 6.4, -1.4, 1.0);
          } else {
            spawnShockwave(end, 0xfde68a, 2.2, 0.26);
            spawnBurst(end, 0xfde68a, 12, 4.6, -1.2, 0.85);
          }
        }
        sfx.throwItem();
        if (hit) sfx.hit(1.1);
        triggerImpactJuice(hit ? 0.52 : 0.22, hit ? 0.04 : 0.015, hit ? 3.6 : 1.8);
      },
      onThrow: (thrower, pos, dir, targetOwnerId, targetBody) => {
        sfx.throwItem();
        spawnShockwave(pos, 0xfdba74, 2.1, 0.24);
        spawnBurst(pos, 0xffedd5, 9, 4.4, -2.0, 0.9);
        if (thrower.isPlayer) {
          triggerImpactJuice(0.32, 0.028, 2.4);
        }

        if (targetOwnerId) {
          const victim = fighterMap.get(targetOwnerId);
          if (!victim || victim.isOut) return;
          victim.ignoreCollisionsWithCharacter(thrower.slot, 0.4);
          victim.markAttacker(thrower.id);
          // Override knockback cleanly for a huge, gratifying toss!
          const horizSpeed = victim.koTimer > 0 ? 12.2 : 10.2;
          const vy = victim.koTimer > 0 ? 6.0 : 5.2;
          for (const entry of victim.parts.values()) {
            entry.body.setLinvel(
              { x: dir.x * horizSpeed, y: vy, z: dir.z * horizSpeed },
              true,
            );
          }
          // Dramatic end-over-end tumble spin
          victim.torso.applyTorqueImpulse({ x: -dir.z * 26, y: 8, z: dir.x * 26 }, true);
        } else if (targetBody && targetBody.isValid()) {
          targetBody.setLinvel(
            { x: dir.x * 13.5, y: 5.4, z: dir.z * 13.5 },
            true,
          );
          targetBody.setAngvel(
            { x: -dir.z * 9, y: (Math.random() - 0.5) * 6, z: dir.x * 9 },
            true,
          );
        }
      },
      isOwnerKO: (ownerId) => {
        const c = fighterMap.get(ownerId);
        return Boolean(c && !c.isOut && c.koTimer > 0);
      },
      getFloorGrabTarget: (grabber) => {
        const gp = grabber.pelvis.translation();
        const fwdX = -Math.sin(grabber.facingYaw);
        const fwdZ = -Math.cos(grabber.facingYaw);

        // 1. Prioritize any KO'd fighter lying on the floor within reach
        let bestKO: { body: RAPIER.RigidBody; ownerId: string; pos: THREE.Vector3; score: number } | null = null;
        for (const f of fighters) {
          const other = f.character;
          if (other.id === grabber.id || other.isOut || other.koTimer <= 0) continue;
          const candidates = [other.torso, other.pelvis, other.head, other.leftThigh, other.rightThigh];
          for (const b of candidates) {
            const bt = b.translation();
            const dx = bt.x - gp.x;
            const dz = bt.z - gp.z;
            const hd = Math.hypot(dx, dz);
            if (hd > 1.95 || bt.y > gp.y + 0.25) continue;
            const fwdDot = hd > 0.05 ? (dx * fwdX + dz * fwdZ) / hd : 1;
            // Generous arc in front + very close radius all around feet
            if (hd > 0.85 && fwdDot < 0.1) continue;
            const partBias = b === other.torso ? -0.15 : b === other.pelvis ? -0.1 : 0;
            const score = hd + partBias - fwdDot * 0.25;
            if (!bestKO || score < bestKO.score) {
              bestKO = {
                body: b,
                ownerId: other.id,
                pos: new THREE.Vector3(bt.x, bt.y, bt.z),
                score,
              };
            }
          }
        }
        if (bestKO) {
          return { body: bestKO.body, ownerId: bestKO.ownerId, isKO: true, pos: bestKO.pos };
        }

        // 2. Otherwise gently crouch down toward a low crate/plank right in front
        let foundProp: { body: RAPIER.RigidBody; pos: THREE.Vector3; score: number } | undefined;
        const probePos = { x: gp.x + fwdX * 0.72, y: gp.y - 0.38, z: gp.z + fwdZ * 0.72 };
        physics.world.intersectionsWithShape(
          probePos,
          { x: 0, y: 0, z: 0, w: 1 },
          new RAPIER.Ball(0.85),
          (col) => {
            if (col.isSensor()) return true;
            const meta = physics.getColliderMeta(col.handle);
            if (!meta || (meta.kind !== 'crate' && meta.kind !== 'plank')) return true;
            const b = col.parent();
            if (!b || !b.isValid()) return true;
            const bt = b.translation();
            if (bt.y > 0.78) return true;
            const d = Math.hypot(bt.x - gp.x, bt.z - gp.z);
            if (!foundProp || d < foundProp.score) {
              foundProp = { body: b, pos: new THREE.Vector3(bt.x, bt.y, bt.z), score: d };
            }
            return true;
          },
        );
        if (foundProp) {
          return { body: foundProp.body, isKO: false, pos: foundProp.pos };
        }
        return null;
      },
    });
    fighters.push({
      character: ragdoll,
      ai: cfg.isPlayer ? null : new BotAI(),
      lastGrabLeft: false,
      lastGrabRight: false,
    });
    fighterMap.set(cfg.id, ragdoll);
  }

  const allCharacters = fighters.map((f) => f.character);
  const playerEntry = fighters[0];
  const player = playerEntry.character;
  const applyPlayerArchetype = (id: string): PlayerArchetype => {
    const archetype = PLAYER_ARCHETYPES.find((option) => option.id === id);
    if (!archetype) throw new Error(`Unknown player archetype: ${id}`);
    player.setPlayerArchetype(archetype);
    fighterSelectEl.value = archetype.id;
    selectedMenuCharacter = archetype.id;
    for (const card of characterChoiceCards) {
      const selected = card.dataset.archetype === archetype.id;
      card.classList.toggle('is-selected', selected);
      card.setAttribute('aria-pressed', String(selected));
    }
    fighterPowerEl.textContent = `${archetype.powerName} · V`;
    fighterDescriptionEl.textContent = archetype.description;
    return archetype;
  };
  applyPlayerArchetype(PLAYER_ARCHETYPES[0].id);

  // Cached racer progress dots for Parkour mini track
  const racerDots = new Map<string, HTMLSpanElement>();
  for (const f of fighters) {
    const hex = `#${f.character.config.primaryColor.toString(16).padStart(6, '0')}`;
    const dot = document.createElement('span');
    dot.className = `pk-racer-dot${f.character.isPlayer ? ' is-player' : ''}`;
    dot.style.background = hex;
    dot.style.left = '0%';
    dot.title = f.character.name;
    pkTrackEl.appendChild(dot);
    racerDots.set(f.character.id, dot);
  }

  // ─── Camera State (smooth third-person orbit decoupled from ragdoll rotation) ───
  let camYaw = 0;
  let camPitch = 0.42;
  let camDist = 9.5;
  let menuOpen = true;
  const syncTouchControlsVisibility = (): void => {
    touchControlsEl.classList.toggle(
      'hidden',
      !hasTouchInput ||
        menuOpen ||
        !hasStartedGame ||
        !keybindsOverlayEl.classList.contains('hidden'),
    );
  };
  let cameraSensitivity = 1;
  try {
    const storedSensitivity = Number(window.localStorage.getItem('wobble-brawl-camera-sensitivity-v1'));
    if (Number.isFinite(storedSensitivity) && storedSensitivity >= 0.5 && storedSensitivity <= 2) {
      cameraSensitivity = storedSensitivity;
    }
  } catch {
    console.warn('Could not read saved camera sensitivity; using the default.');
  }
  cameraSensitivityEl.value = String(cameraSensitivity);
  cameraSensitivityValueEl.textContent = `${cameraSensitivity.toFixed(1)}x`;
  let camDragging = false;
  let lastMouseX = 0;
  let lastMouseY = 0;

  const camTarget = new THREE.Vector3(0, 1.2, 3.2);
  const desiredCamTarget = new THREE.Vector3();
  const desiredCamPos = new THREE.Vector3();
  const currentCamPos = new THREE.Vector3(0, 5.5, 11.5);
  const ringOutCameraFocus = new THREE.Vector3();
  let ringOutCameraFocusTimer = 0;
  camera.position.copy(currentCamPos);

  let modeRequestId = 0;
  const switchMode = async (next: GameMode): Promise<void> => {
    const requestId = ++modeRequestId;
    let nextParkour: ParkourCourse | null = null;
    if (next === 'parkour') {
      try {
        nextParkour = await ensureParkour();
      } catch (error) {
        console.error('Unable to load Parkour mode.', error);
        if (requestId === modeRequestId) showBanner('PARKOUR FAILED TO LOAD', 'ringout');
        return;
      }
      if (requestId !== modeRequestId) return;
    }

    if (next === mode) return;
    mode = next;
    modeBrawlBtn.classList.toggle('active', next === 'brawl');
    modeParkourBtn.classList.toggle('active', next === 'parkour');
    scoresEl.classList.toggle('hidden', next !== 'brawl');
    parkourHudEl.classList.toggle('hidden', next !== 'parkour');

    if (next === 'brawl') {
      parkour?.setActive(false);
      arena.setActive(true);
      for (const f of fighters) {
        f.character.score = 0;
        const sp = f.character.config.spawn;
        f.character.respawn(sp.x, sp.y, sp.z, sp.yaw ?? 0);
        f.lastGrabLeft = false;
        f.lastGrabRight = false;
      }
      camYaw = 0;
      camPitch = 0.42;
      camDist = 9.5;
      selectedMenuMode = 'brawl';
      showBanner('BRAWL ARENA', 'reset');
    } else {
      if (!nextParkour) throw new Error('Parkour course was not loaded before switching modes.');
      arena.setActive(false);
      nextParkour.setActive(true);
      for (const f of fighters) {
        const sp = nextParkour.getStartSpawn(f.character.slot);
        f.character.respawn(sp.x, sp.y, sp.z, sp.yaw);
        f.lastGrabLeft = false;
        f.lastGrabRight = false;
      }
      camYaw = 0;
      camPitch = 0.38;
      camDist = 9.0;
      selectedMenuMode = 'parkour';
      showBanner('PARKOUR RACE', 'reset');
    }
    updateHUD();
  };

  const setMenuScreen = (showMapSelection: boolean): void => {
    modeCharacterScreenEl.classList.toggle('hidden', showMapSelection);
    modeCharacterScreenEl.setAttribute('aria-hidden', String(showMapSelection));
    mapSelectScreenEl.classList.toggle('hidden', !showMapSelection);
    mapSelectScreenEl.setAttribute('aria-hidden', String(!showMapSelection));
  };
  const renderMapChoices = (): void => {
    const choices =
      selectedMenuMode === 'brawl' ? BRAWL_MAP_CHOICES : PARKOUR_MAP_CHOICES;
    mapSelectionTitleEl.textContent =
      selectedMenuMode === 'brawl' ? 'CHOOSE A BRAWL MAP' : 'CHOOSE A PARKOUR MAP';
    mapSelectionDescriptionEl.textContent =
      selectedMenuMode === 'brawl'
        ? 'Pick the arena for this match.'
        : 'Pick the course for this race.';
    selectedMapId =
      selectedMenuMode === 'brawl'
        ? selectedBrawlMap
        : PARKOUR_MAP_CHOICES[0].id;
    mapChoiceGridEl.replaceChildren();

    for (const choice of choices) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'map-choice-card';
      card.dataset.mapId = choice.id;
      card.setAttribute('aria-pressed', String(choice.id === selectedMapId));
      card.classList.toggle('is-selected', choice.id === selectedMapId);

      const image = document.createElement('img');
      image.src = choice.image;
      image.alt = '';
      image.width = 240;
      image.height = 140;

      const title = document.createElement('strong');
      title.textContent = choice.title;
      const description = document.createElement('span');
      description.textContent = choice.description;
      card.append(image, title, description);
      card.addEventListener('click', () => {
        selectedMapId = choice.id;
        if (selectedMenuMode === 'brawl') {
          selectedBrawlMap = choice.id as BrawlMapId;
        }
        for (const candidate of mapChoiceGridEl.querySelectorAll<HTMLButtonElement>('.map-choice-card')) {
          const selected = candidate === card;
          candidate.classList.toggle('is-selected', selected);
          candidate.setAttribute('aria-pressed', String(selected));
        }
        mapMenuStatusEl.textContent = '';
      });
      mapChoiceGridEl.appendChild(card);
    }
  };
  const openMainMenu = (): void => {
    menuOpen = true;
    clearTouchInputs();
    syncTouchControlsVisibility();
    menuStaticFrameReady = false;
    keys.clear();
    selectedMenuMode = mode;
    selectedMenuCharacter = fighterSelectEl.value;
    if (mode === 'brawl') selectedBrawlMap = arena.mapId;
    menuStatusEl.textContent = '';
    mapMenuStatusEl.textContent = '';
    menuReturnBtn.classList.toggle('hidden', !hasStartedGame);
    setMenuScreen(false);
    for (const card of modeChoiceCards) {
      const selected = card.dataset.gameMode === selectedMenuMode;
      card.classList.toggle('is-selected', selected);
      card.setAttribute('aria-pressed', String(selected));
    }
    for (const card of characterChoiceCards) {
      const selected = card.dataset.archetype === selectedMenuCharacter;
      card.classList.toggle('is-selected', selected);
      card.setAttribute('aria-pressed', String(selected));
    }
    mainMenuEl.classList.remove('hidden');
    menuOpenBtn.setAttribute('aria-expanded', 'true');
  };
  const startFromMainMenu = async (): Promise<void> => {
    menuPlayBtn.disabled = true;
    mapMenuStatusEl.textContent = 'LOADING...';
    try {
      const selectedMode = selectedMenuMode;
      if (selectedMode === 'brawl' && selectedMapId !== 'rooftop' && selectedMapId !== 'candy' && selectedMapId !== 'neon') {
        throw new Error(`Unknown Brawl map: ${selectedMapId}`);
      }
      const mapChanged = selectedMode === 'brawl' && arena.mapId !== selectedMapId;
      if (selectedMode === 'brawl' && mapChanged) {
        arena.setMap(selectedMapId as BrawlMapId);
      }
      applyPlayerArchetype(selectedMenuCharacter);
      if (selectedMode !== mode) await switchMode(selectedMode);
      if (selectedMode !== mode) {
        mapMenuStatusEl.textContent = 'Could not load that map. Try again.';
        return;
      }
      if (mapChanged && selectedMode === 'brawl') resetMatch(false);
      menuOpen = false;
      hasStartedGame = true;
      syncTouchControlsVisibility();
      mainMenuEl.classList.add('hidden');
      menuOpenBtn.setAttribute('aria-expanded', 'false');
      mapMenuStatusEl.textContent = '';
    } catch (error) {
      console.error('Unable to start the selected game mode.', error);
      mapMenuStatusEl.textContent = 'Could not start the game. Try again.';
    } finally {
      menuPlayBtn.disabled = false;
    }
  };

  for (const card of modeChoiceCards) {
    card.addEventListener('click', () => {
      const choice = card.dataset.gameMode;
      if (choice !== 'brawl' && choice !== 'parkour') return;
      selectedMenuMode = choice;
      for (const candidate of modeChoiceCards) {
        const selected = candidate === card;
        candidate.classList.toggle('is-selected', selected);
        candidate.setAttribute('aria-pressed', String(selected));
      }
    });
  }
  for (const card of characterChoiceCards) {
    card.addEventListener('click', () => {
      const id = card.dataset.archetype;
      if (!id || !PLAYER_ARCHETYPES.some((archetype) => archetype.id === id)) return;
      selectedMenuCharacter = id;
      for (const candidate of characterChoiceCards) {
        const selected = candidate === card;
        candidate.classList.toggle('is-selected', selected);
        candidate.setAttribute('aria-pressed', String(selected));
      }
    });
  }
  menuNextBtn.addEventListener('click', () => {
    renderMapChoices();
    setMenuScreen(true);
  });
  mapBackBtn.addEventListener('click', () => {
    mapMenuStatusEl.textContent = '';
    setMenuScreen(false);
  });
  menuReturnBtn.addEventListener('click', () => {
    menuOpen = false;
    keys.clear();
    syncTouchControlsVisibility();
    mainMenuEl.classList.add('hidden');
    menuOpenBtn.setAttribute('aria-expanded', 'false');
    menuOpenBtn.focus();
  });
  menuOpenBtn.addEventListener('click', openMainMenu);
  menuPlayBtn.addEventListener('click', () => void startFromMainMenu());

  const resetMatch = (resetArenaProps = true): void => {
    if (mode === 'parkour') {
      const course = getParkour();
      course.resetRun();
      for (const f of fighters) {
        const sp = course.getStartSpawn(f.character.slot);
        f.character.respawn(sp.x, sp.y, sp.z, sp.yaw);
        f.lastGrabLeft = false;
        f.lastGrabRight = false;
      }
      camYaw = 0;
      camPitch = 0.38;
      camDist = 9.0;
      showBanner('RACE RESET', 'reset');
      updateHUD();
      return;
    }

    for (const f of fighters) {
      f.character.score = 0;
      const sp = f.character.config.spawn;
      f.character.respawn(sp.x, sp.y, sp.z, sp.yaw ?? 0);
      f.lastGrabLeft = false;
      f.lastGrabRight = false;
    }
    if (resetArenaProps) arena.resetProps();
    camYaw = 0;
    camPitch = 0.42;
    camDist = 9.5;
    showBanner('MATCH RESET', 'reset');
    updateScoresUI();
  };

  modeBrawlBtn.addEventListener('click', () => {
    sfx.unlock();
    void switchMode('brawl');
  });
  modeParkourBtn.addEventListener('click', () => {
    sfx.unlock();
    if (mode !== 'parkour') void switchMode('parkour');
  });

  // ─── Scoreboard UI (cached DOM nodes, updated in-place — zero thrashing!) ───
  interface ScoreNode {
    el: HTMLDivElement;
    dot: HTMLSpanElement;
    nameEl: HTMLSpanElement;
    valEl: HTMLSpanElement;
    stateEl: HTMLSpanElement;
    lastScore: number;
  }
  const scoreNodes = new Map<string, ScoreNode>();
  for (const f of fighters) {
    const hex = `#${f.character.config.primaryColor.toString(16).padStart(6, '0')}`;
    const entry = document.createElement('div');
    entry.className = `score-entry${f.character.isPlayer ? ' is-player' : ''}`;

    const dot = document.createElement('span');
    dot.className = 'score-dot';
    dot.style.background = hex;

    const nameEl = document.createElement('span');
    nameEl.className = 'score-name';
    nameEl.textContent = f.character.name;

    const valEl = document.createElement('span');
    valEl.className = 'score-val';
    valEl.textContent = '0';

    const stateEl = document.createElement('span');
    stateEl.className = 'score-state';
    stateEl.textContent = 'KO';

    entry.append(dot, nameEl, valEl, stateEl);
    scoresEl.appendChild(entry);
    scoreNodes.set(f.character.id, { el: entry, dot, nameEl, valEl, stateEl, lastScore: 0 });
  }

  interface WorldIndicatorNode {
    character: RagdollCharacter;
    el: HTMLDivElement;
    crown: HTMLSpanElement;
    name: HTMLSpanElement;
    score: HTMLSpanElement;
    state: HTMLSpanElement;
    anchor: THREE.Vector3;
    width: number;
    height: number;
    screenX: number;
    screenY: number;
    placedY: number;
    priority: number;
  }
  const worldIndicatorNodes = new Map<string, WorldIndicatorNode>();
  const worldIndicatorsEl = document.getElementById('world-indicators')!;
  for (const f of fighters) {
    const character = f.character;
    const marker = document.createElement('div');
    marker.className = `world-marker${character.isPlayer ? ' is-player' : ''}`;
    marker.style.setProperty(
      '--marker-color',
      `#${character.config.primaryColor.toString(16).padStart(6, '0')}`,
    );

    const crown = document.createElement('span');
    crown.className = 'world-marker-crown';
    crown.textContent = '♛';
    crown.hidden = true;

    const name = document.createElement('span');
    name.className = 'world-marker-name';
    name.textContent = character.name;

    const score = document.createElement('span');
    score.className = 'world-marker-score';
    score.textContent = '0';

    const state = document.createElement('span');
    state.className = 'world-marker-state';

    marker.append(crown, name, score, state);
    worldIndicatorsEl.appendChild(marker);
    worldIndicatorNodes.set(character.id, {
      character,
      el: marker,
      crown,
      name,
      score,
      state,
      anchor: new THREE.Vector3(),
      width: 0,
      height: 0,
      screenX: 0,
      screenY: 0,
      placedY: 0,
      priority: 0,
    });
  }

  const measureWorldIndicator = (marker: WorldIndicatorNode): void => {
    marker.width = marker.el.offsetWidth;
    marker.height = marker.el.offsetHeight;
  };
  for (const marker of worldIndicatorNodes.values()) measureWorldIndicator(marker);

  const updateScoresUI = (): void => {
    let leaderId: string | null = null;
    let leaderScore = 0;
    let tiedForLead = false;
    for (const f of fighters) {
      const { score, id } = f.character;
      if (score > leaderScore) {
        leaderScore = score;
        leaderId = id;
        tiedForLead = false;
      } else if (score > 0 && score === leaderScore) {
        tiedForLead = true;
      }
    }

    for (const f of fighters) {
      const node = scoreNodes.get(f.character.id);
      const c = f.character;
      if (node) {
        if (c.score !== node.lastScore) {
          node.valEl.textContent = String(c.score);
          if (c.score > node.lastScore) {
            node.el.classList.remove('bump');
            void node.el.offsetWidth;
            node.el.classList.add('bump');
            window.setTimeout(() => node.el.classList.remove('bump'), 220);
          }
          node.lastScore = c.score;
        }
        node.el.classList.toggle('is-out', c.isOut);
        node.el.classList.toggle('is-ko', !c.isOut && c.koTimer > 0);
        if (c.isOut) {
          node.stateEl.textContent = 'OUT';
        } else if (c.koTimer > 0) {
          node.stateEl.textContent = 'KO';
        }
      }

      const marker = worldIndicatorNodes.get(c.id);
      if (marker) {
        let sizeChanged = false;
        const scoreText = String(c.score);
        if (marker.score.textContent !== scoreText) {
          marker.score.textContent = scoreText;
          sizeChanged = true;
        }
        if (marker.el.classList.contains('is-out') !== c.isOut) {
          marker.el.classList.toggle('is-out', c.isOut);
          sizeChanged = true;
        }
        const stateText = c.isOut ? 'OUT!' : '';
        if (marker.state.textContent !== stateText) {
          marker.state.textContent = stateText;
          sizeChanged = true;
        }
        marker.crown.hidden = tiedForLead || leaderScore === 0 || leaderId !== c.id;
        if (sizeChanged) measureWorldIndicator(marker);
      }
    }
  };
  updateScoresUI();

  const projectedMarkers: WorldIndicatorNode[] = [];
  const placedMarkers: WorldIndicatorNode[] = [];
  const compareWorldIndicatorPriority = (a: WorldIndicatorNode, b: WorldIndicatorNode): number =>
    b.priority - a.priority;
  const updateWorldIndicators = (): void => {
    projectedMarkers.length = 0;
    placedMarkers.length = 0;
    for (const marker of worldIndicatorNodes.values()) {
      const character = marker.character;
      const important = character.isPlayer || character.koTimer > 0 || !marker.crown.hidden;
      if (character.isOut || !important) {
        if (marker.el.style.display !== 'none') marker.el.style.display = 'none';
        continue;
      }
      const head = character.head.translation();
      const projected = marker.anchor.set(head.x, head.y + 0.68, head.z).project(camera);
      if (
        projected.z < -1 ||
        projected.z > 1 ||
        Math.abs(projected.x) > 1.15 ||
        Math.abs(projected.y) > 1.15
      ) {
        if (marker.el.style.display !== 'none') marker.el.style.display = 'none';
        continue;
      }
      if (marker.el.style.display !== 'flex') marker.el.style.display = 'flex';
      marker.screenX = (projected.x * 0.5 + 0.5) * window.innerWidth;
      marker.screenY = (-projected.y * 0.5 + 0.5) * window.innerHeight;
      marker.priority = character.isPlayer ? 3 : !marker.crown.hidden ? 2 : 1;
      projectedMarkers.push(marker);
    }

    projectedMarkers.sort(compareWorldIndicatorPriority);
    for (const item of projectedMarkers) {
      let y = item.screenY;
      for (const other of placedMarkers) {
        const horizontalOverlap =
          Math.abs(item.screenX - other.screenX) < (item.width + other.width) * 0.5 + 8;
        const verticalOverlap =
          Math.abs(y - other.placedY) < (item.height + other.height) * 0.5 + 8;
        if (horizontalOverlap && verticalOverlap) {
          y = other.placedY - item.height - other.height * 0.5 - 8;
        }
      }
      if (y < item.height + 8) y = item.screenY + item.height + 8;
      item.placedY = y;
      item.el.style.transform =
        `translate3d(${item.screenX.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`;
      placedMarkers.push(item);
    }
  };

  fighterSelectEl.addEventListener('change', () => {
    const archetype = applyPlayerArchetype(fighterSelectEl.value);
    const scoreNode = scoreNodes.get(player.id);
    if (scoreNode) {
      scoreNode.nameEl.textContent = player.name;
      scoreNode.dot.style.background = `#${archetype.primaryColor.toString(16).padStart(6, '0')}`;
    }
    const worldMarker = worldIndicatorNodes.get(player.id);
    if (worldMarker) {
      if (worldMarker.name.textContent !== player.name) {
        worldMarker.name.textContent = player.name;
        measureWorldIndicator(worldMarker);
      }
      worldMarker.el.style.setProperty(
        '--marker-color',
        `#${archetype.primaryColor.toString(16).padStart(6, '0')}`,
      );
    }
    const racerDot = racerDots.get(player.id);
    if (racerDot) {
      racerDot.style.background = `#${archetype.primaryColor.toString(16).padStart(6, '0')}`;
      racerDot.title = player.name;
    }
    const racerState = parkour?.getRacerState(player.id);
    if (racerState) {
      racerState.name = player.name;
      racerState.color = archetype.primaryColor;
    }
    showBanner(`${archetype.name} · ${archetype.powerName}`, 'reset');
  });

  // ─── Input State ───
  const keys = new Set<string>();
  let grabLeftHeld = false;
  let grabRightHeld = false;
  let leftDownAt = 0;
  let rightDownAt = 0;
  let pendingJump = false;
  let pendingHeadbutt = false;
  let pendingDodge = false;
  let pendingThrow = false;
  let pendingSpecial = false;
  let pendingPunchLeft = false;
  let pendingPunchRight = false;
  let touchMoveX = 0;
  let touchMoveY = 0;
  let touchGrabHeld = false;
  let touchLiftHeld = false;
  let touchStickPointerId: number | null = null;
  const activeTouchActions = new Map<
    number,
    { button: HTMLButtonElement; action: TouchAction; startedAt: number }
  >();
  const touchGrabPointers = new Set<number>();
  const touchLiftPointers = new Set<number>();

  function resetTouchStick(): void {
    touchStickPointerId = null;
    touchMoveX = 0;
    touchMoveY = 0;
    touchStickKnobEl.style.transform = 'translate(0, 0)';
    touchStickEl.classList.remove('is-active');
  }

  function clearTouchInputs(): void {
    for (const { button } of activeTouchActions.values()) {
      button.classList.remove('is-pressed');
    }
    activeTouchActions.clear();
    touchGrabPointers.clear();
    touchLiftPointers.clear();
    touchGrabHeld = false;
    touchLiftHeld = false;
    pendingJump = false;
    pendingHeadbutt = false;
    pendingDodge = false;
    pendingThrow = false;
    pendingSpecial = false;
    pendingPunchLeft = false;
    pendingPunchRight = false;
    resetTouchStick();
  }

  let keybindStorageNotice = 'Saved on this device.';
  let keyBindings: KeyBindings = { ...DEFAULT_KEY_BINDINGS };
  try {
    const savedBindings = window.localStorage.getItem(KEY_BINDINGS_STORAGE_KEY);
    if (savedBindings) {
      const parsed: unknown = JSON.parse(savedBindings);
      if (isValidKeyBindings(parsed)) {
        keyBindings = parsed;
      } else {
        keybindStorageNotice = 'Saved bindings were invalid; defaults are active.';
      }
    }
  } catch {
    keybindStorageNotice = 'Could not read saved bindings; defaults are active.';
  }

  const bindButtons = Array.from(
    keybindsOverlayEl.querySelectorAll<HTMLButtonElement>('[data-key-action]'),
  );
  let capturingAction: KeyBindingAction | null = null;
  const renderKeyBindings = (): void => {
    for (const button of bindButtons) {
      const action = KEY_BINDING_ACTIONS.find((item) => item.action === button.dataset.keyAction)?.action;
      if (!action) continue;
      const label = formatKeyCode(keyBindings[action]);
      button.textContent = label;
      button.setAttribute('aria-label', `Change ${action} key binding, currently ${label}`);
      button.classList.toggle('is-listening', capturingAction === action);
      if (capturingAction === action) button.textContent = 'Press a key';
    }
    moveKeycodeEl.textContent = [
      keyBindings.moveForward,
      keyBindings.moveLeft,
      keyBindings.moveBack,
      keyBindings.moveRight,
    ].map(formatKeyCode).join('');
    jumpKeycodeEl.textContent = formatKeyCode(keyBindings.jump);
    liftKeycodeEl.textContent = formatKeyCode(keyBindings.lift);
    throwKeycodeEl.textContent = formatKeyCode(keyBindings.throw);
    dodgeKeycodeEl.textContent = formatKeyCode(keyBindings.dodge);
    headbuttKeycodeEl.textContent = formatKeyCode(keyBindings.headbutt);
    specialKeycodeEl.textContent = formatKeyCode(keyBindings.special);
    resetKeycodeEl.textContent = formatKeyCode(keyBindings.reset);
  };
  const saveKeyBindings = (): void => {
    try {
      window.localStorage.setItem(KEY_BINDINGS_STORAGE_KEY, JSON.stringify(keyBindings));
      keybindStorageNotice = 'Bindings saved on this device.';
    } catch {
      keybindStorageNotice = 'Bindings work for this session but could not be saved.';
    }
    keybindsStatusEl.textContent = keybindStorageNotice;
  };
  const isGameKey = (code: string): boolean =>
    Object.values(keyBindings).includes(code) ||
    CAMERA_KEY_CODES.includes(code) ||
    (keyBindings.lift === 'ShiftLeft' && code === 'ShiftRight');
  const closeKeybinds = (): void => {
    capturingAction = null;
    renderKeyBindings();
    keybindsOverlayEl.classList.add('hidden');
    keybindsOverlayEl.setAttribute('aria-hidden', 'true');
    syncTouchControlsVisibility();
    keys.clear();
    (menuOpen ? menuKeybindsBtn : keybindsBtn).focus();
  };
  const openKeybinds = (): void => {
    keys.clear();
    capturingAction = null;
    renderKeyBindings();
    keybindsStatusEl.textContent = keybindStorageNotice;
    keybindsOverlayEl.classList.remove('hidden');
    keybindsOverlayEl.setAttribute('aria-hidden', 'false');
    syncTouchControlsVisibility();
    keybindsCloseBtn.focus();
  };
  renderKeyBindings();

  keybindsBtn.addEventListener('click', openKeybinds);
  menuKeybindsBtn.addEventListener('click', () => keybindsBtn.click());
  keybindsCloseBtn.addEventListener('click', closeKeybinds);
  keybindsOverlayEl.addEventListener('click', (event) => {
    if (event.target === keybindsOverlayEl) closeKeybinds();
  });
  keybindsResetBtn.addEventListener('click', () => {
    keyBindings = { ...DEFAULT_KEY_BINDINGS };
    capturingAction = null;
    saveKeyBindings();
    renderKeyBindings();
  });
  for (const button of bindButtons) {
    button.addEventListener('click', () => {
      const action = KEY_BINDING_ACTIONS.find((item) => item.action === button.dataset.keyAction)?.action;
      if (!action) return;
      if (capturingAction === action) {
        capturingAction = null;
        keybindsStatusEl.textContent = keybindStorageNotice;
        renderKeyBindings();
        return;
      }
      capturingAction = action;
      keybindsStatusEl.textContent = `Press a key for ${KEY_BINDING_ACTIONS.find((item) => item.action === action)?.label}. Escape cancels.`;
      renderKeyBindings();
    });
  }

  let headbuttFlashTimer = 0;
  let throwFlashTimer = 0;
  const touchActionButtons = Array.from(
    touchControlsEl.querySelectorAll<HTMLButtonElement>('[data-touch-action]'),
  );
  const isTouchAction = (action: string | undefined): action is TouchAction =>
    action === 'jump' ||
    action === 'grab' ||
    action === 'lift' ||
    action === 'throw' ||
    action === 'dodge' ||
    action === 'headbutt' ||
    action === 'special';
  const releaseTouchAction = (pointerId: number): void => {
    const active = activeTouchActions.get(pointerId);
    if (!active) return;
    activeTouchActions.delete(pointerId);
    if (![...activeTouchActions.values()].some(({ button }) => button === active.button)) {
      active.button.classList.remove('is-pressed');
    }

    if (active.action === 'grab') {
      touchGrabPointers.delete(pointerId);
      touchGrabHeld = touchGrabPointers.size > 0;
      if (
        touchGrabPointers.size === 0 &&
        performance.now() - active.startedAt < 180 &&
        !player.leftGrab &&
        !player.rightGrab
      ) {
        pendingPunchLeft = true;
        pendingPunchRight = true;
      }
    } else if (active.action === 'lift') {
      touchLiftPointers.delete(pointerId);
      touchLiftHeld = touchLiftPointers.size > 0;
    }
  };

  const updateTouchStick = (clientX: number, clientY: number): void => {
    const rect = touchStickEl.getBoundingClientRect();
    const maxDistance = Math.min(rect.width, rect.height) * 0.34;
    const dx = clientX - (rect.left + rect.width / 2);
    const dy = clientY - (rect.top + rect.height / 2);
    const distance = Math.hypot(dx, dy);
    const scale = distance > maxDistance ? maxDistance / distance : 1;
    const knobX = dx * scale;
    const knobY = dy * scale;
    touchMoveX = knobX / maxDistance;
    touchMoveY = -knobY / maxDistance;
    touchStickKnobEl.style.transform = `translate(${knobX}px, ${knobY}px)`;
  };

  touchStickEl.addEventListener('pointerdown', (event: PointerEvent) => {
    if (touchStickPointerId !== null || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    sfx.unlock();
    touchStickPointerId = event.pointerId;
    touchStickEl.setPointerCapture(event.pointerId);
    touchStickEl.classList.add('is-active');
    updateTouchStick(event.clientX, event.clientY);
  });
  touchStickEl.addEventListener('pointermove', (event: PointerEvent) => {
    if (event.pointerId !== touchStickPointerId) return;
    updateTouchStick(event.clientX, event.clientY);
  });
  for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    touchStickEl.addEventListener(eventName, (event: PointerEvent) => {
      if (event.pointerId === touchStickPointerId) resetTouchStick();
    });
  }

  for (const button of touchActionButtons) {
    const action = button.dataset.touchAction;
    if (!isTouchAction(action)) continue;
    button.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (activeTouchActions.has(event.pointerId)) return;
      sfx.unlock();
      button.setPointerCapture(event.pointerId);
      activeTouchActions.set(event.pointerId, {
        button,
        action,
        startedAt: performance.now(),
      });
      button.classList.add('is-pressed');
      switch (action) {
        case 'jump':
          pendingJump = true;
          break;
        case 'grab':
          touchGrabPointers.add(event.pointerId);
          touchGrabHeld = true;
          break;
        case 'lift':
          touchLiftPointers.add(event.pointerId);
          touchLiftHeld = true;
          break;
        case 'throw':
          pendingThrow = true;
          throwFlashTimer = 0.22;
          break;
        case 'dodge':
          pendingDodge = true;
          break;
        case 'headbutt':
          pendingHeadbutt = true;
          headbuttFlashTimer = 0.22;
          break;
        case 'special':
          pendingSpecial = true;
          break;
      }
    });
    for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      button.addEventListener(eventName, (event: PointerEvent) => {
        event.stopPropagation();
        releaseTouchAction(event.pointerId);
      });
    }
  }

  window.addEventListener('keydown', (e) => {
    if (!keybindsOverlayEl.classList.contains('hidden')) {
      if (e.code === 'Escape') {
        e.preventDefault();
        if (capturingAction) {
          capturingAction = null;
          keybindsStatusEl.textContent = keybindStorageNotice;
          renderKeyBindings();
        } else {
          closeKeybinds();
        }
        return;
      }
      if (!capturingAction) {
        if (e.code === 'Tab') {
          const focusable = Array.from(
            keybindsOverlayEl.querySelectorAll<HTMLElement>('button:not(:disabled)'),
          );
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }
        return;
      }
      e.preventDefault();
      if (e.repeat) return;
      if (RESERVED_KEY_CODES.has(e.code) || e.code === 'Unidentified') {
        keybindsStatusEl.textContent = 'That key is reserved. Choose another key.';
        return;
      }
      const conflict = KEY_BINDING_ACTIONS.find(
        ({ action }) => action !== capturingAction && keyBindings[action] === e.code,
      );
      if (conflict) {
        keybindsStatusEl.textContent = `${formatKeyCode(e.code)} is already assigned to ${conflict.label}.`;
        return;
      }
      keyBindings[capturingAction] = e.code;
      capturingAction = null;
      saveKeyBindings();
      renderKeyBindings();
      return;
    }
    if (menuOpen) return;
    if (e.target instanceof HTMLSelectElement) return;
    sfx.unlock();
    if (isGameKey(e.code)) e.preventDefault();
    if (!e.repeat) {
      if (e.code === keyBindings.jump) pendingJump = true;
      if (e.code === keyBindings.headbutt) {
        pendingHeadbutt = true;
        headbuttFlashTimer = 0.22;
      }
      if (e.code === keyBindings.throw) {
        pendingThrow = true;
        throwFlashTimer = 0.22;
      }
      if (e.code === keyBindings.special) pendingSpecial = true;
      if (
        e.code === keyBindings.dodge ||
        (keyBindings.lift === 'ShiftLeft' &&
          (e.code === 'ShiftLeft' || e.code === 'ShiftRight') &&
          !player.isGrabbingAny() &&
          !grabLeftHeld &&
          !grabRightHeld)
      ) {
        pendingDodge = true;
      }
      if (e.code === keyBindings.reset) resetMatch();
    }
    keys.add(e.code);
  });

  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });

  window.addEventListener('blur', () => {
    keys.clear();
    grabLeftHeld = false;
    grabRightHeld = false;
    camDragging = false;
    clearTouchInputs();
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    sfx.unlock();
    if (e.button === 0) {
      if (e.altKey) {
        camDragging = true;
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        return;
      }
      grabLeftHeld = true;
      leftDownAt = performance.now();
    } else if (e.button === 2) {
      grabRightHeld = true;
      rightDownAt = performance.now();
    } else if (e.button === 1) {
      e.preventDefault();
      camDragging = true;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'touch') return;
    const now = performance.now();
    if (e.button === 0) {
      if (camDragging && e.altKey) {
        camDragging = false;
        return;
      }
      if (grabLeftHeld) {
        grabLeftHeld = false;
        // Quick tap without locking onto a grab throws a punch!
        if (now - leftDownAt < 180 && !player.leftGrab) {
          pendingPunchLeft = true;
        }
      }
    } else if (e.button === 2) {
      if (grabRightHeld) {
        grabRightHeld = false;
        if (now - rightDownAt < 180 && !player.rightGrab) {
          pendingPunchRight = true;
        }
      }
    } else if (e.button === 1) {
      camDragging = false;
    }
  });

  window.addEventListener('pointermove', (e) => {
    if (!camDragging) return;
    const dx = e.clientX - lastMouseX;
    const dy = e.clientY - lastMouseY;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
    camYaw -= dx * 0.0065 * cameraSensitivity;
    camPitch = Math.max(0.18, Math.min(1.08, camPitch + dy * 0.0055 * cameraSensitivity));
  });

  cameraSensitivityEl.addEventListener('input', () => {
    cameraSensitivity = Number(cameraSensitivityEl.value);
    cameraSensitivityValueEl.textContent = `${cameraSensitivity.toFixed(1)}x`;
    try {
      window.localStorage.setItem('wobble-brawl-camera-sensitivity-v1', String(cameraSensitivity));
    } catch {
      menuStatusEl.textContent = 'Camera sensitivity applies for this session only.';
    }
  });

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      camDist = Math.max(5.5, Math.min(16, camDist + e.deltaY * 0.007));
    },
    { passive: false },
  );

  camResetBtn.addEventListener('click', () => {
    camYaw = 0;
    camPitch = 0.42;
    camDist = 9.5;
  });

  const setMuted = (muted: boolean): void => {
    sfx.muted = muted;
    muteBtn.classList.toggle('muted', muted);
    iconSoundOn.classList.toggle('hidden', muted);
    iconSoundOff.classList.toggle('hidden', !muted);
    menuSoundBtn.textContent = `SOUND: ${muted ? 'OFF' : 'ON'}`;
    menuSoundBtn.setAttribute('aria-pressed', String(!muted));
  };
  const toggleSound = (): void => {
    sfx.unlock();
    setMuted(!sfx.muted);
  };
  setMuted(false);
  muteBtn.addEventListener('click', toggleSound);
  menuSoundBtn.addEventListener('click', toggleSound);

  window.addEventListener('resize', () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    for (const marker of worldIndicatorNodes.values()) measureWorldIndicator(marker);
  });

  const buildPlayerInput = (): RagdollInput => {
    let forward = touchMoveY;
    let right = touchMoveX;
    if (keys.has(keyBindings.moveForward)) forward += 1;
    if (keys.has(keyBindings.moveBack)) forward -= 1;
    if (keys.has(keyBindings.moveRight)) right += 1;
    if (keys.has(keyBindings.moveLeft)) right -= 1;

    // Camera-relative horizontal basis
    const fwdX = -Math.sin(camYaw);
    const fwdZ = -Math.cos(camYaw);
    const rightX = Math.cos(camYaw);
    const rightZ = -Math.sin(camYaw);

    let moveX = fwdX * forward + rightX * right;
    let moveZ = fwdZ * forward + rightZ * right;
    const len = Math.hypot(moveX, moveZ);
    if (len > 1) {
      moveX /= len;
      moveZ /= len;
    }

    const input: RagdollInput = {
      moveX,
      moveZ,
      jump: pendingJump,
      grabLeft: grabLeftHeld || touchGrabHeld,
      grabRight: grabRightHeld || touchGrabHeld,
      punchLeft: pendingPunchLeft,
      punchRight: pendingPunchRight,
      lift:
        keys.has(keyBindings.lift) ||
        (keyBindings.lift === 'ShiftLeft' && keys.has('ShiftRight')) ||
        touchLiftHeld,
      headbutt: pendingHeadbutt,
      special: pendingSpecial,
      dodge: pendingDodge,
      throw: pendingThrow,
      aimYaw: camYaw,
    };

    pendingJump = false;
    pendingHeadbutt = false;
    pendingDodge = false;
    pendingThrow = false;
    pendingSpecial = false;
    pendingPunchLeft = false;
    pendingPunchRight = false;
    return input;
  };

  // ─── Fixed Timestep Decoupled Render Loop ───
  let accumulator = 0;
  let lastFrameTime = performance.now();
  let fpsFrames = 0;
  let fpsTimer = 0;
  let uiTimer = 0;
  let menuStaticFrameReady = false;

  const tickFixed = (): void => {
    // Update camera keyboard orbit
    const orbitSpeed = 2.0;
    if (keys.has('ArrowLeft') || keys.has('KeyQ')) camYaw += orbitSpeed * FIXED_DT;
    if (keys.has('ArrowRight') || keys.has('KeyC')) camYaw -= orbitSpeed * FIXED_DT;
    if (keys.has('ArrowUp')) camPitch = Math.min(1.08, camPitch + 1.2 * FIXED_DT);
    if (keys.has('ArrowDown')) camPitch = Math.max(0.18, camPitch - 1.2 * FIXED_DT);

    // Compute inputs & run ragdoll controllers
    for (const f of fighters) {
      if (f.character.isOut) {
        if (mode === 'brawl') {
          f.character.respawnTimer -= FIXED_DT;
          if (f.character.respawnTimer <= 0) {
            const rx = (Math.random() - 0.5) * 6.5;
            const rz = (Math.random() - 0.5) * 6.5;
            f.character.respawn(rx, 4.2, rz, f.character.isPlayer ? camYaw : Math.random() * Math.PI * 2);
          }
        }
        continue;
      }

      let input: RagdollInput;
      if (!f.ai) {
        input = buildPlayerInput();
      } else if (mode === 'parkour') {
        input = f.ai.computeParkourInput(f.character, allCharacters, getParkour(), FIXED_DT);
      } else {
        input = f.ai.computeInput(f.character, allCharacters, FIXED_DT);
      }

      f.lastGrabLeft = input.grabLeft;
      f.lastGrabRight = input.grabRight;
      f.character.fixedUpdate(input, FIXED_DT);
    }

    // Update parkour kinematic hazards/platforms BEFORE physics.step()
    if (mode === 'parkour') {
      getParkour().fixedUpdate(allCharacters, FIXED_DT);
    }

    // Step Rapier at fixed 60Hz
    physics.step();

    // Immediately clamp any physics solver spikes on active fighters (both Brawl & Parkour!)
    for (const f of fighters) {
      f.character.clampPostStepVelocities();
    }

    // Process head KO impacts & melee hits in BOTH modes (hammers & shoves bonk in Parkour!)
    for (const f of fighters) {
      f.character.processImpactEvents(
        fighterMap,
        mode === 'brawl' ? (colHandle, dmg) => arena.damageCrateByCollider(colHandle, dmg) : () => {},
        FIXED_DT,
      );
    }

    if (mode === 'brawl') {

      // Process breakable crates & debris cleanup
      arena.fixedUpdate(FIXED_DT);

      // Resolve ring-outs while falling characters are still in view.
      for (const f of fighters) {
        const c = f.character;
        if (c.isOut) continue;
        if (c.pelvis.translation().y < RING_OUT_Y) {
          const fallPos = c.getPosition();
          const explosionY = Math.max(fallPos.y - 0.25, 0.15);
          const explosionPos = new THREE.Vector3(fallPos.x, explosionY, fallPos.z);
          spawnRingOutExplosion(explosionPos, c.config.primaryColor);
          spawnRingOutCaption(explosionPos);
          showRingOutDrama();
          ringOutSlowMoTimer = Math.max(ringOutSlowMoTimer, 0.48);
          triggerImpactJuice(c.isPlayer ? 1.0 : 0.55, c.isPlayer ? 0.12 : 0.075, c.isPlayer ? 6.0 : 3.2);
          if (c.isPlayer) {
            ringOutCameraFocus.copy(explosionPos);
            ringOutCameraFocusTimer = 1.35;
          }

          for (const handle of c.getAllBodyHandles()) {
            releaseAllGrabsForBody(handle);
          }

          const attacker = c.lastAttackerId ? fighterMap.get(c.lastAttackerId) : undefined;
          if (attacker && attacker.id !== c.id) {
            attacker.score += 1;
          }
          sfx.ringOut();
          c.setOutOfPlay();
          updateScoresUI();
        }
      }
    }
  };

  const updateHUD = (): void => {
    handLeftEl.className = 'dock-item grab-key';
    if (player.leftGrab) handLeftEl.classList.add('grabbed');
    else if (grabLeftHeld) handLeftEl.classList.add('active');

    handRightEl.className = 'dock-item grab-key';
    if (player.rightGrab) handRightEl.classList.add('grabbed');
    else if (grabRightHeld) handRightEl.classList.add('active');

    const liftHeld =
      keys.has(keyBindings.lift) ||
      (keyBindings.lift === 'ShiftLeft' && keys.has('ShiftRight'));
    liftKeyEl.classList.toggle('active', liftHeld && player.isGrabbingAny());
    throwKeyEl.classList.toggle('throw-ready', player.hasDynamicGrab());
    throwKeyEl.classList.toggle('pulse', throwFlashTimer > 0);
    dodgeKeyEl.classList.toggle('dodge-active', player.dodgeTimer > 0);
    dodgeKeyEl.classList.toggle('cooldown', player.dodgeTimer <= 0 && player.dodgeCooldown > 0);
    headbuttKeyEl.classList.toggle('pulse', headbuttFlashTimer > 0);
    const specialCoolingDown = player.specialCooldown > 0;
    const specialCooldownProgress = Math.max(
      0,
      Math.min(1, 1 - player.specialCooldown / player.specialCooldownDuration),
    );
    const specialCooldownPercent = Math.round(specialCooldownProgress * 100);
    specialKeyEl.classList.toggle('cooldown', specialCoolingDown);
    specialCooldownEl.classList.toggle('is-cooling', specialCoolingDown);
    specialCooldownLabelEl.textContent = specialCoolingDown ? 'SPECIAL COOLDOWN' : 'SPECIAL READY';
    specialCooldownTimeEl.textContent = specialCoolingDown
      ? `${player.specialCooldown.toFixed(1)}s`
      : 'READY';
    specialKeyStateEl.textContent = specialCoolingDown
      ? `${player.specialCooldown.toFixed(1)}s`
      : 'READY';
    specialCooldownFillEl.style.width = `${specialCooldownPercent}%`;
    specialCooldownTrackEl.setAttribute('aria-valuenow', String(specialCooldownPercent));

    if (player.isOut && mode === 'brawl') {
      const rem = Math.max(0, player.respawnTimer);
      respawnCountdownEl.textContent = `RESPAWN IN ${Math.ceil(rem)}s`;
      respawnCountdownEl.classList.remove('hidden');
    } else {
      respawnCountdownEl.classList.add('hidden');
    }

    updateScoresUI();
    if (mode === 'parkour') {
      const pk = getParkour().getState();
      pkTimeEl.textContent = formatTime(pk.elapsed);
      pkRankEl.textContent = formatOrdinal(pk.playerRank);
      pkCpEl.textContent = `${pk.playerCheckpoint}/${pk.totalCheckpoints}`;
      pkBestEl.textContent = pk.bestTime !== null ? formatTime(pk.bestTime) : '—';
      for (const r of pk.racers) {
        const dot = racerDots.get(r.id);
        if (dot) dot.style.left = `${Math.max(2, Math.min(98, r.progress * 100)).toFixed(1)}%`;
        const marker = worldIndicatorNodes.get(r.id);
        if (marker) {
          const rankText = formatOrdinal(r.rank);
          if (marker.score.textContent !== rankText) {
            marker.score.textContent = rankText;
            measureWorldIndicator(marker);
          }
          marker.crown.hidden = r.rank !== 1;
        }
      }
    }
  };

  const animate = (now: number): void => {
    requestAnimationFrame(animate);

    if (menuOpen && menuStaticFrameReady) {
      lastFrameTime = now;
      return;
    }

    const frameDt = Math.min((now - lastFrameTime) / 1000, 0.05);
    lastFrameTime = now;
    if (ringOutSlowMoTimer > 0) ringOutSlowMoTimer = Math.max(0, ringOutSlowMoTimer - frameDt);
    if (headbuttFlashTimer > 0) headbuttFlashTimer = Math.max(0, headbuttFlashTimer - frameDt);
    if (throwFlashTimer > 0) throwFlashTimer = Math.max(0, throwFlashTimer - frameDt);

    // Hit-stop freeze frame on crisp KO impacts (visual FX & camera shake stay alive!)
    if (menuOpen) {
      accumulator = 0;
    } else if (hitStopTimer > 0) {
      hitStopTimer = Math.max(0, hitStopTimer - frameDt);
    } else {
      accumulator += frameDt * (ringOutSlowMoTimer > 0 ? 0.28 : 1);
      let steps = 0;
      while (accumulator >= FIXED_DT && steps < 4) {
        tickFixed();
        accumulator -= FIXED_DT;
        steps++;
      }
      if (steps === 4) accumulator = 0;
    }

    // Sync visuals
    for (const f of fighters) {
      f.character.syncVisuals(frameDt, {
        grabLeft: f.lastGrabLeft,
        grabRight: f.lastGrabRight,
      });
    }
    if (mode === 'brawl') arena.syncVisuals(frameDt);
    else getParkour().syncVisuals(frameDt);

    // Update expanding shockwave rings
    for (let i = shockwaves.length - 1; i >= 0; i--) {
      const sw = shockwaves[i];
      sw.age += frameDt;
      if (sw.age >= sw.maxAge) {
        scene.remove(sw.mesh);
        (sw.mesh.material as THREE.Material).dispose();
        shockwaves.splice(i, 1);
        continue;
      }
      const k = sw.age / sw.maxAge;
      const eased = 1 - Math.pow(1 - k, 3);
      sw.mesh.scale.setScalar(0.35 + eased * sw.maxScale);
      sw.mesh.lookAt(camera.position);
      (sw.mesh.material as THREE.MeshBasicMaterial).opacity = (1 - k) * 0.9;
    }

    // Update ghost dodge afterimages
    for (let i = afterimages.length - 1; i >= 0; i--) {
      const ai = afterimages[i];
      ai.age += frameDt;
      if (ai.age >= ai.maxAge) {
        scene.remove(ai.group);
        for (const m of ai.mats) m.dispose();
        afterimages.splice(i, 1);
        continue;
      }
      const k = ai.age / ai.maxAge;
      for (const m of ai.mats) {
        m.opacity = (1 - k) * 0.42;
      }
    }

    for (let i = specialVisuals.length - 1; i >= 0; i--) {
      const effect = specialVisuals[i];
      effect.age += frameDt;
      if (effect.age >= effect.maxAge) {
        scene.remove(effect.group);
        effect.group.traverse((object) => {
          if (object instanceof THREE.Mesh || object instanceof THREE.Line) {
            object.geometry.dispose();
          }
        });
        for (const { material } of effect.materials) material.dispose();
        specialVisuals.splice(i, 1);
        continue;
      }
      const progress = effect.age / effect.maxAge;
      effect.update?.(progress);
      const fade = Math.pow(1 - progress, 0.8);
      for (const effectMaterial of effect.materials) {
        effectMaterial.material.opacity = effectMaterial.opacity * fade;
      }
    }

    // Update burst FX particles
    for (let i = dustParticles.length - 1; i >= 0; i--) {
      const p = dustParticles[i];
      p.age += frameDt;
      if (p.age >= p.maxAge) {
        scene.remove(p.mesh);
        p.batch.remaining--;
        if (p.batch.remaining === 0) p.batch.material.dispose();
        dustParticles.splice(i, 1);
        continue;
      }
      const progress = p.age / p.maxAge;
      p.mesh.position.addScaledVector(p.velocity, frameDt);
      p.velocity.y += 0.2 * frameDt;
      const puffScale = p.startScale * (0.55 + progress * 0.9);
      p.mesh.scale.set(puffScale, puffScale * 0.62, puffScale);
      p.mesh.rotation.y += frameDt * 1.8;
      p.batch.material.opacity = (1 - progress) * 0.28;
    }

    for (let i = burstParticles.length - 1; i >= 0; i--) {
      const p = burstParticles[i];
      p.age += frameDt;
      if (p.age >= p.maxAge) {
        scene.remove(p.mesh);
        p.batch.remaining--;
        if (p.batch.remaining === 0) p.batch.material.dispose();
        burstParticles.splice(i, 1);
        continue;
      }
      const k = p.age / p.maxAge;
      p.mesh.position.addScaledVector(p.vel, frameDt);
      p.vel.y += p.gravity * frameDt;
      p.mesh.scale.setScalar(p.startScale * (1 - k * 0.78));
      p.mesh.rotation.x += frameDt * 6;
      p.mesh.rotation.y += frameDt * 5;
      (p.mesh.material as THREE.MeshBasicMaterial).opacity = (1 - k) * 0.9;
    }

    // Smooth third-person follow camera tracking player's Pelvis (ignores ragdoll spin!)
    const pPos = player.pelvis.translation();
    if (player.isOut && ringOutCameraFocusTimer > 0) {
      ringOutCameraFocusTimer = Math.max(0, ringOutCameraFocusTimer - frameDt);
      desiredCamTarget.copy(ringOutCameraFocus);
    } else if (!player.isOut) {
      desiredCamTarget.set(pPos.x, Math.max(-2.5, pPos.y + 0.55), pPos.z);
    } else {
      // Gently drift back toward arena center during respawn countdown
      desiredCamTarget.set(0, 1.0, 0);
    }
    const targetSmooth = 1 - Math.exp(-8.5 * frameDt);
    camTarget.lerp(desiredCamTarget, targetSmooth);

    const horizDist = Math.cos(camPitch) * camDist;
    const vertDist = Math.sin(camPitch) * camDist;
    desiredCamPos.set(
      camTarget.x + Math.sin(camYaw) * horizDist,
      camTarget.y + vertDist,
      camTarget.z + Math.cos(camYaw) * horizDist,
    );
    const posSmooth = 1 - Math.exp(-7.0 * frameDt);
    currentCamPos.lerp(desiredCamPos, posSmooth);

    // Apply decaying micro camera shake & subtle FOV impact kick on KOs / big hits
    camShake = Math.max(0, camShake - frameDt * 3.1);
    const shakeMag = camShake * camShake * 0.42;
    camera.position.set(
      currentCamPos.x + (Math.random() - 0.5) * shakeMag,
      currentCamPos.y + (Math.random() - 0.5) * shakeMag * 0.85,
      currentCamPos.z + (Math.random() - 0.5) * shakeMag,
    );
    camera.lookAt(camTarget);
    camRoll *= Math.exp(-7.5 * frameDt);
    camera.rotateZ(camRoll);

    if (camFovKick > 0.01) {
      camFovKick *= Math.exp(-10.5 * frameDt);
      camera.fov = 52 + camFovKick;
      camera.updateProjectionMatrix();
    } else if (camera.fov !== 52) {
      camera.fov = 52;
      camera.updateProjectionMatrix();
    }

    // Keep directional shadow frustum centered on player across full 88m Parkour course
    sun.position.set(camTarget.x + 12, camTarget.y + 22, camTarget.z + 10);
    sun.target.position.copy(camTarget);

    updateWorldIndicators();
    renderer.render(scene, camera);
    if (menuOpen) menuStaticFrameReady = true;

    // FPS counter & periodic UI refresh
    fpsFrames++;
    fpsTimer += frameDt;
    if (fpsTimer >= 0.4) {
      const fps = Math.round(fpsFrames / fpsTimer);
      fpsEl.textContent = `${fps}`;
      fpsFrames = 0;
      fpsTimer = 0;
    }

    uiTimer += frameDt;
    if (uiTimer >= 0.1) {
      uiTimer = 0;
      updateHUD();
    }
  };

  requestAnimationFrame(animate);
}

bootstrap().catch((err) => {
  console.error('Failed to initialize Wobble Brawl:', err);
  const banner = document.getElementById('banner-container');
  if (banner) {
    banner.innerHTML = `<div class="banner ringout">Init Error: ${String(err)}</div>`;
  }
});
