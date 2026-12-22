// bike.js — кокпит от первого лица: руль, тормозные ручки, перчатки и рукава,
// вилка, переднее колесо с крылом, фара и мини-компьютер.
// root добавляется в camera, поэтому кокпит всегда в кадре и реагирует на руление,
// подвеску, тряску обочины и наклон. Все размеры — в метрах в системе координат камеры
// (x — вправо, y — вверх, z — назад; камера смотрит в -Z).

import * as THREE from 'three';

const V_UP = new THREE.Vector3(0, 1, 0);
const R_WHEEL = 0.345;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const clampNum = (v, a, b) => Math.max(a, Math.min(b, v));

const PIVOT = new THREE.Vector3(0, -0.30, -0.47); // ось рулевой колонки
const GRIP = { x: 0.305, y: 0.014, z: -0.024 };    // центр грипсы в системе рулевой группы
const AXLE = new THREE.Vector3(0, -0.87, -0.31);   // ось переднего колеса в системе рулевой группы

function tube(a, b, r, mat, radial = 8) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, radial), mat);
  mesh.position.copy(a).add(b).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(V_UP, dir.normalize());
  return mesh;
}

/** Рукав-«кость»: цилиндр с сужением от локтя (низ) к запястью (верх), растягивается по длине. */
function makeSleeve(mat, rWrist, rElbow) {
  const geo = new THREE.CylinderGeometry(rWrist, rElbow, 1, 10, 1);
  geo.translate(0, 0.5, 0);
  return new THREE.Mesh(geo, mat);
}

const _dir = new THREE.Vector3();
function setSleeve(mesh, from, to) {
  _dir.subVectors(to, from);
  const len = Math.max(0.01, _dir.length());
  mesh.position.copy(from);
  mesh.quaternion.setFromUnitVectors(V_UP, _dir.multiplyScalar(1 / len));
  mesh.scale.set(1, len, 1);
}

function ball(mat, sx, sy, sz, x, y, z) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 9), mat);
  m.scale.set(sx, sy, sz);
  m.position.set(x, y, z);
  return m;
}

export function createBike() {
  const root = new THREE.Group();
  const cockpit = new THREE.Group();
  root.add(cockpit);

  // ---------- материалы (ночные, но читаемые: тёмный металл, резина, ткань, тёплые акценты) ----------
  const matFrame = new THREE.MeshStandardMaterial({ color: 0x232a34, metalness: 0.6, roughness: 0.4 });
  const matMetal = new THREE.MeshStandardMaterial({ color: 0x9aa6b4, metalness: 0.9, roughness: 0.26 });
  const matGold = new THREE.MeshStandardMaterial({ color: 0xb08a52, metalness: 0.85, roughness: 0.3 });
  const matRubber = new THREE.MeshStandardMaterial({ color: 0x121418, roughness: 0.95, metalness: 0.02 });
  const matTire = new THREE.MeshStandardMaterial({ color: 0x16181c, roughness: 0.92, metalness: 0.04 });
  const matJacket = new THREE.MeshStandardMaterial({ color: 0x2a3646, roughness: 0.82, metalness: 0 });
  const matAccent = new THREE.MeshStandardMaterial({
    color: 0xc05f24, roughness: 0.66, metalness: 0.05, emissive: 0x552406, emissiveIntensity: 0.6,
  });
  const matGlove = new THREE.MeshStandardMaterial({ color: 0x1d222b, roughness: 0.86, metalness: 0.02 });
  const matSnow = new THREE.MeshStandardMaterial({
    color: 0xa8bdd2, roughness: 0.94, metalness: 0, emissive: 0x141e28, emissiveIntensity: 0.5,
  });

  // ---------- рулевая группа: вращается вокруг рулевой колонки ----------
  let leverL = null;
  let leverR = null;
  const steerG = new THREE.Group();
  steerG.position.copy(PIVOT);
  cockpit.add(steerG);

  // рулевой стакан и вынос
  steerG.add(tube(new THREE.Vector3(0, -0.34, -0.075), new THREE.Vector3(0, -0.02, -0.05), 0.026, matFrame));
  const clamp = new THREE.Mesh(new THREE.BoxGeometry(0.062, 0.05, 0.062), matFrame);
  clamp.position.set(0, 0.0, -0.052);
  steerG.add(clamp);
  for (const side of [-1, 1]) {
    const bolt = new THREE.Mesh(new THREE.CylinderGeometry(0.009, 0.009, 0.07, 6), matMetal);
    bolt.rotation.z = Math.PI / 2;
    bolt.position.set(side * 0.034, 0.0, -0.052);
    steerG.add(bolt);
  }

  // руль: центральная труба + изогнутые концы с подъёмом и загибом к райдеру
  steerG.add(tube(new THREE.Vector3(-0.11, 0, -0.055), new THREE.Vector3(0.11, 0, -0.055), 0.0135, matFrame));
  for (const s of [-1, 1]) {
    steerG.add(tube(
      new THREE.Vector3(s * 0.10, 0, -0.055),
      new THREE.Vector3(s * 0.25, GRIP.y, GRIP.z),
      0.0135, matFrame,
    ));
    const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.0195, 0.0195, 0.125, 10), matRubber);
    grip.rotation.z = Math.PI / 2;
    grip.position.set(s * GRIP.x, GRIP.y, GRIP.z);
    steerG.add(grip);
    // насечки на грипсе
    for (const dx of [-0.045, 0, 0.045]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.02, 0.0032, 5, 10), matFrame);
      ring.rotation.y = Math.PI / 2;
      ring.position.set(s * GRIP.x + dx, GRIP.y, GRIP.z);
      steerG.add(ring);
    }
    // тормозная ручка на кронштейне (поворачивается при торможении)
    const lever = new THREE.Group();
    lever.position.set(s * 0.195, 0.004, -0.045);
    lever.add(tube(new THREE.Vector3(0, 0, 0), new THREE.Vector3(s * 0.115, -0.012, -0.042), 0.0075, matMetal, 6));
    lever.add(ball(matMetal, 0.012, 0.012, 0.012, s * 0.118, -0.013, -0.046));
    steerG.add(lever);
    if (s < 0) leverL = lever; else leverR = lever;
  }

  // снег на руле
  const barSnow = ball(matSnow, 0.11, 0.006, 0.013, 0, 0.017, -0.054);
  steerG.add(barSnow);
  for (const s of [-1, 1]) {
    steerG.add(ball(matSnow, 0.03, 0.004, 0.009, s * 0.155, 0.019, -0.044));
  }

  // ---------- мини-компьютер с янтарным экраном ----------
  const screenCv = document.createElement('canvas');
  screenCv.width = 128;
  screenCv.height = 80;
  const screenCtx = screenCv.getContext('2d');
  const screenTex = new THREE.CanvasTexture(screenCv);
  screenTex.colorSpace = THREE.SRGBColorSpace;

  function drawScreen(kmh) {
    const c = screenCtx;
    c.fillStyle = '#150b04';
    c.fillRect(0, 0, 128, 80);
    c.fillStyle = '#ffb45c';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.font = '800 50px "Segoe UI", system-ui, sans-serif';
    c.fillText(String(kmh), 64, 35);
    c.font = '700 12px "Segoe UI", system-ui, sans-serif';
    c.fillStyle = 'rgba(255,176,96,0.72)';
    c.fillText('КМ/Ч', 64, 69);
    screenTex.needsUpdate = true;
  }
  drawScreen(0);

  const computer = new THREE.Group();
  computer.position.set(0, 0.034, -0.047);
  computer.rotation.x = 0.72; // экран наклонён к райдеру
  const compBody = new THREE.Mesh(new THREE.BoxGeometry(0.086, 0.018, 0.058), matFrame);
  computer.add(compBody);
  const compScreen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.07, 0.04),
    new THREE.MeshBasicMaterial({ map: screenTex, toneMapped: true, fog: false }),
  );
  compScreen.material.color.setRGB(1.45, 1.3, 1.15); // чуть выше 1 — экран мягко уходит в bloom
  compScreen.rotation.x = -Math.PI / 2;
  compScreen.position.set(0, 0.0096, -0.002);
  computer.add(compScreen);
  steerG.add(computer);

  // ---------- вилка, крыло, фара ----------
  for (const s of [-1, 1]) {
    const top = new THREE.Vector3(s * 0.072, -0.35, -0.078);
    const mid = new THREE.Vector3(s * 0.076, -0.56, -0.175);
    const bot = new THREE.Vector3(s * 0.079, -0.875, -0.31);
    steerG.add(tube(top, mid, 0.026, matGold, 10));
    steerG.add(tube(mid, bot, 0.024, matFrame, 10));
    steerG.add(ball(matFrame, 0.03, 0.02, 0.03, bot.x, bot.y, bot.z));
  }
  const crown = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.045, 0.075), matFrame);
  crown.position.set(0, -0.335, -0.076);
  crown.rotation.x = -0.28;
  steerG.add(crown);
  steerG.add(ball(matSnow, 0.085, 0.012, 0.03, 0, -0.312, -0.07));

  // фара на кронштейне над крылом
  const lampBody = new THREE.Mesh(new THREE.BoxGeometry(0.088, 0.056, 0.078), matFrame);
  lampBody.position.set(0, -0.46, -0.50);
  lampBody.rotation.x = -0.22;
  steerG.add(lampBody);
  const lampRim = new THREE.Mesh(new THREE.BoxGeometry(0.072, 0.044, 0.012), matMetal);
  lampRim.position.set(0, -0.468, -0.541);
  lampRim.rotation.x = -0.22;
  steerG.add(lampRim);
  steerG.add(tube(new THREE.Vector3(0, -0.36, -0.09), new THREE.Vector3(0, -0.44, -0.47), 0.011, matFrame, 6));

  // переднее колесо
  const wheel = new THREE.Group();
  wheel.position.copy(AXLE);
  const tire = new THREE.Mesh(new THREE.TorusGeometry(R_WHEEL - 0.045, 0.045, 8, 28), matTire);
  tire.rotation.y = Math.PI / 2;
  wheel.add(tire);
  const rim = new THREE.Mesh(new THREE.TorusGeometry(0.258, 0.013, 6, 28), matMetal);
  rim.rotation.y = Math.PI / 2;
  wheel.add(rim);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.13, 10), matFrame);
  hub.rotation.z = Math.PI / 2;
  wheel.add(hub);
  const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.088, 0.088, 0.005, 16), matMetal);
  rotor.rotation.z = Math.PI / 2;
  rotor.position.x = -0.052;
  wheel.add(rotor);
  for (let i = 0; i < 8; i++) {
    const sp = new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.5, 4), matMetal);
    sp.rotation.x = (i * Math.PI) / 8;
    wheel.add(sp);
  }
  steerG.add(wheel);

  // крыло над колесом + снежная кромка (не вращается вместе с колесом)
  const fenderGeo = new THREE.TorusGeometry(0.405, 0.028, 5, 12, Math.PI * 0.62);
  fenderGeo.rotateZ(Math.PI * 0.19);
  fenderGeo.rotateY(Math.PI / 2);
  const fender = new THREE.Mesh(fenderGeo, matFrame);
  fender.position.copy(AXLE);
  steerG.add(fender);
  const fenderSnowGeo = new THREE.TorusGeometry(0.428, 0.012, 4, 10, Math.PI * 0.3);
  fenderSnowGeo.rotateZ(Math.PI * 0.35);
  fenderSnowGeo.rotateY(Math.PI / 2);
  const fenderSnow = new THREE.Mesh(fenderSnowGeo, matSnow);
  fenderSnow.position.copy(AXLE);
  steerG.add(fenderSnow);

  // ---------- перчатки (в системе рулевой группы, но в cockpit — чтобы следовать за грипсой) ----------
  const hands = [];
  for (const s of [-1, 1]) {
    const hand = new THREE.Group();
    hand.add(ball(matGlove, 0.05, 0.036, 0.06, s * 0.012, 0.03, 0.006));          // ладонь поверх грипсы
    hand.add(ball(matGlove, 0.044, 0.03, 0.04, -s * 0.004, -0.012, -0.006));      // согнутые пальцы
    const thumb = ball(matGlove, 0.022, 0.022, 0.042, -s * 0.04, 0.012, 0.022);   // большой палец
    thumb.rotation.y = s * 0.5;
    hand.add(thumb);
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.008, 0.04), matAccent); // тёплая нашивка
    stripe.position.set(s * 0.012, 0.058, 0.008);
    stripe.rotation.x = -0.25;
    hand.add(stripe);
    cockpit.add(hand);
    hands.push(hand);
  }
  hands[0].position.set(PIVOT.x - GRIP.x, PIVOT.y + GRIP.y, PIVOT.z + GRIP.z);
  hands[1].position.set(PIVOT.x + GRIP.x, PIVOT.y + GRIP.y, PIVOT.z + GRIP.z);

  // ---------- рукава (динамические «кости» от локтя к запястью) ----------
  const armL = makeSleeve(matJacket, 0.044, 0.064);
  const armR = makeSleeve(matJacket, 0.044, 0.064);
  const cuffL = new THREE.Mesh(new THREE.CylinderGeometry(0.046, 0.046, 0.036, 10), matAccent);
  const cuffR = new THREE.Mesh(new THREE.CylinderGeometry(0.046, 0.046, 0.036, 10), matAccent);
  cockpit.add(armL, armR, cuffL, cuffR);
  for (const s of [-1, 1]) {
    cockpit.add(ball(matJacket, 0.066, 0.066, 0.066, s * 0.4, -0.38, -0.19)); // локоть (за кадром)
  }

  const elbowL = new THREE.Vector3(-0.4, -0.38, -0.19);
  const elbowR = new THREE.Vector3(0.4, -0.38, -0.19);
  const gripL = new THREE.Vector3();
  const gripR = new THREE.Vector3();
  const wristL = new THREE.Vector3();
  const wristR = new THREE.Vector3();

  // без теней: кокпит в паре десятков сантиметров от камеры
  root.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = false;
      o.receiveShadow = false;
    }
  });

  // ---------- анимация ----------
  let wheelAngle = 0;
  let lastKmh = -1;

  function update(dt, st) {
    const {
      speed = 0, steer = 0, lean = 0, suspension = 0, offroad = 0, time = 0, brake = false, pedal = false,
      drift = 0, latVel = 0,
    } = st || {};

    const sr = Math.min(1, speed / 24);
    const vib = offroad * sr; // тряска только на земле: в полёте offroad уже 0
    wheelAngle -= (speed * dt) / R_WHEEL;

    // Ручная езда: пока крутишь педали, руль и корпус чуть покачиваются в такт
    const pedAmp = pedal && !st.airborne ? Math.min(1, speed / 5) : 0;
    const pedPhase = time * (5.2 + speed * 0.16);
    const pedWobble = Math.sin(pedPhase) * 0.018 * pedAmp;
    const pedBob = Math.abs(Math.sin(pedPhase)) * 0.007 * pedAmp;

    // Занос: кокпит «плывёт» в сторону скольжения, байк кренится сильнее, руль
    // приходится подруливать в противофазе — добавляем живую дрожь и раскачку.
    const dr = clamp01(drift);
    const driftSway = clampNum(latVel, -7, 7) * 0.006 * dr;
    const driftRoll = dr * steer * 0.13 + Math.sin(time * 7.3) * 0.018 * dr;
    const counter = Math.sin(time * 12.5 + 0.7) * 0.035 * dr * Math.abs(steer);
    const driftBob = -Math.abs(Math.sin(time * 6.1 + 0.4)) * 0.012 * dr;

    // лёгкая «жизнь» кокпита: подвеска, вибрация скорости, грызня обочины, наклон
    cockpit.position.set(
      Math.sin(time * 43.0) * 0.004 * vib + Math.sin(time * 21.0) * 0.0012 * sr - pedWobble * 0.35 - driftSway,
      -suspension * 0.2 + pedBob + driftBob + Math.sin(time * 27.0) * 0.005 * vib + Math.sin(time * 2.1 + 0.8) * 0.003,
      0,
    );
    cockpit.rotation.z = lean * 0.25 + steer * 0.012 + pedWobble + driftRoll;
    cockpit.rotation.x = -suspension * 0.3 + Math.sin(time * 23.0 + 0.6) * 0.004 * vib + dr * 0.025;
    cockpit.rotation.y = -steer * 0.035 * dr + counter * 0.4;

    // руль: поворот + мелкая тряска на обочине + скоростной дребезг; в заносе — шире и с подруливанием
    steerG.rotation.y = -steer * (0.34 + 0.1 * dr) + counter;
    steerG.rotation.z = Math.sin(time * 41.0) * vib * 0.055 + Math.sin(time * 19.0) * sr * 0.004 + steer * (0.05 + 0.09 * dr);
    steerG.rotation.x = Math.sin(time * 33.0 + 1.0) * vib * 0.03 + Math.sin(time * 9.7) * 0.012 * dr;

    // тормозные ручки поджимаются к грипсе
    if (leverL) leverL.rotation.z = -brake * 0.24;
    if (leverR) leverR.rotation.z = brake * 0.24;

    wheel.rotation.x = wheelAngle;

    // грипсы в системе кокпита → перчатки и запястья
    _dir.set(-GRIP.x, GRIP.y, GRIP.z).applyEuler(steerG.rotation).add(steerG.position);
    gripL.copy(_dir);
    _dir.set(GRIP.x, GRIP.y, GRIP.z).applyEuler(steerG.rotation).add(steerG.position);
    gripR.copy(_dir);

    hands[0].position.copy(gripL);
    hands[0].quaternion.setFromEuler(steerG.rotation);
    hands[1].position.copy(gripR);
    hands[1].quaternion.setFromEuler(steerG.rotation);

    wristL.set(gripL.x + 0.004, gripL.y + 0.04, gripL.z + 0.072);
    wristR.set(gripR.x - 0.004, gripR.y + 0.04, gripR.z + 0.072);
    setSleeve(armL, elbowL, wristL);
    setSleeve(armR, elbowR, wristR);

    _dir.subVectors(wristL, elbowL).normalize();
    cuffL.position.copy(wristL).addScaledVector(_dir, -0.03);
    cuffL.quaternion.setFromUnitVectors(V_UP, _dir);
    _dir.subVectors(wristR, elbowR).normalize();
    cuffR.position.copy(wristR).addScaledVector(_dir, -0.03);
    cuffR.quaternion.setFromUnitVectors(V_UP, _dir);

    // мини-компьютер: перерисовываем экран только при смене целых км/ч
    const kmh = Math.round(speed * 3.6);
    if (kmh !== lastKmh) {
      lastKmh = kmh;
      drawScreen(kmh);
    }
  }

  return { root, update };
}
