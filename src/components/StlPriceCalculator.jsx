import React, { useState, useEffect, useMemo } from 'react';
import { Canvas } from '@react-three/fiber';
import { OrbitControls, Bounds } from '@react-three/drei';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils';
import { BufferGeometry, Float32BufferAttribute, MeshStandardMaterial, Vector3 } from 'three';
import dayjs from 'dayjs';

const TECHNOLOGIES = ['FDM', 'SLA'];
const MATERIALS = {
  FDM: ['PLA', 'ABS', 'PETG'],
  SLA: ['ABS-like', 'Plant based', 'Translucent'],
};
const MATERIAL_DENSITY = {
  PLA: 1.24,
  ABS: 1.04,
  PETG: 1.27,
  'ABS-like': 1.10,
  'Plant based': 1.08,
  'Translucent': 1.13,
};
const PRINT_SPEED = { FDM: 15, SLA: 5 };
const INFILL_OPTIONS = [10, 20, 30, 50, 70, 100];
const LAYER_HEIGHT_OPTIONS = [0.1, 0.15, 0.2, 0.3];
const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const FILE_REGEX = /\.(stl|step|stp)$/i;
const IS_STEP = (name) => /\.(step|stp)$/i.test(name || '');

// Protótipo: preço B2B x5, mínimo 10 €
const PROTOTYPE_MULTIPLIER = 5;
const PROTOTYPE_MIN_PRICE = 10;
// STL não tem unidades: por defeito mm; opção polegadas (1 in = 25,4 mm)
const UNIT_SCALE = { mm: 1, in: 25.4 };

// Leitor STEP (OpenCascade WASM) carregado só quando é preciso
const OCCT_BASE = `${process.env.PUBLIC_URL || ''}/occt`; // ficheiros em public/occt
let occtPromise = null;
function loadOcct() {
  if (!occtPromise) {
    occtPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `${OCCT_BASE}/occt-import-js.js`;
      script.onload = () =>
        window.occtimportjs({ locateFile: (f) => `${OCCT_BASE}/${f}` }).then(resolve, reject);
      script.onerror = () => reject(new Error('Falha ao carregar o leitor STEP.'));
      document.head.appendChild(script);
    }).catch((err) => {
      occtPromise = null;
      throw err;
    });
  }
  return occtPromise;
}

async function parseStep(buffer) {
  const occt = await loadOcct();
  const result = occt.ReadStepFile(new Uint8Array(buffer), null);
  if (!result.success || !result.meshes.length) throw new Error('Não foi possível ler o ficheiro STEP.');
  const parts = result.meshes.map((m) => {
    const g = new BufferGeometry();
    g.setAttribute('position', new Float32BufferAttribute(m.attributes.position.array, 3));
    if (m.index) g.setIndex(Array.from(m.index.array));
    g.computeVertexNormals();
    return g;
  });
  const merged = parts.length === 1 ? parts[0] : mergeGeometries(parts);
  if (!merged) throw new Error('Não foi possível ler o ficheiro STEP.');
  return merged; // STEP é convertido para mm pelo OpenCascade
}

// PREÇO DE VENDA por grama (com margem já incluída)
const PRICE_PER_GRAM = {
  // FDM
  PLA: 0.065,  // venda final pretendida
  ABS: 0.065,
  PETG: 0.065,
  // SLA
  'Plant based': 1.05,
  'Translucent': 1.3125, // +25%
  'ABS-like': 1.1865,    // +13%
};

// CUSTO (SEBES) por grama — para controlo interno (não mostrado ao cliente)
const COST_PER_GRAM = {
  PLA: 0.065,
  ABS: 0.065,    // ajuste se quiser custos específicos por material
  PETG: 0.065,
  'Plant based': 0.8,
  'Translucent': 1.0,
  'ABS-like': 0.9,
};

function Model({ geometry, color }) {
  const material = useMemo(() => new MeshStandardMaterial({ color }), [color]);
  return <mesh geometry={geometry} material={material} />;
}

// volume real da malha (soma de tetraedros com sinal), em cm³
// scale: unidades do ficheiro -> mm. Se a malha estiver aberta/vazia, usa o bounding box.
function calculateVolume(geometry, scale = 1) {
  const pos = geometry?.attributes?.position;
  if (!pos) return 0;
  const index = geometry.index;
  const triCount = (index ? index.count : pos.count) / 3;
  const idx = (i) => (index ? index.getX(i) : i);
  let vol = 0;
  for (let t = 0; t < triCount; t++) {
    const a = idx(t * 3);
    const b = idx(t * 3 + 1);
    const c = idx(t * 3 + 2);
    const ax = pos.getX(a), ay = pos.getY(a), az = pos.getZ(a);
    const bx = pos.getX(b), by = pos.getY(b), bz = pos.getZ(b);
    const cx = pos.getX(c), cy = pos.getY(c), cz = pos.getZ(c);
    vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  vol = Math.abs(vol / 6);
  if (Number.isFinite(vol) && vol > 0) return (vol * scale ** 3) / 1000; // mm³ -> cm³

  geometry.computeBoundingBox();
  const size = new Vector3();
  geometry.boundingBox.getSize(size);
  return ((size.x * scale) / 10) * ((size.y * scale) / 10) * ((size.z * scale) / 10);
}

export default function StlPriceCalculator() {
  // Dados do cliente
  const [fullName, setFullName] = useState('');
  const [nif, setNif] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');

  // Ficheiro
  const [fileUrl, setFileUrl] = useState(null);
  const [fileUuid, setFileUuid] = useState(null);
  const [fileName, setFileName] = useState('');
  const [geometry, setGeometry] = useState(null);
  const [modelLoading, setModelLoading] = useState(false);
  const [unit, setUnit] = useState('mm'); // só para STL
  const [orderType, setOrderType] = useState('b2b'); // 'b2b' | 'prototype'
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');

  // Parâmetros de impressão
  const [color, setColor] = useState('#d6d6d6'); // cinzento claro por defeito
  const [technology, setTechnology] = useState('FDM');
  const [material, setMaterial] = useState('PLA');
  const [infill, setInfill] = useState(20);
  const [layerHeight, setLayerHeight] = useState(0.2);

  // Quantidade (por defeito 10)
  const [quantity, setQuantity] = useState(10);

  // Observações
  const [comment, setComment] = useState('');

  // Métricas e custo
  const [volume, setVolume] = useState(0);
  const [weight, setWeight] = useState(0);
  const [printTime, setPrintTime] = useState(0);
  const [dueDate, setDueDate] = useState(null);
  const [b2bUnitPrice, setB2bUnitPrice] = useState(0);
  const [prototypeUnitPrice, setPrototypeUnitPrice] = useState(0);
  const unitPrice = orderType === 'prototype' ? prototypeUnitPrice : b2bUnitPrice;

  const [sending, setSending] = useState(false);

  // ao mudar tecnologia, garantir um material válido
  useEffect(() => {
    setMaterial(MATERIALS[technology][0]);
  }, [technology]);

  // carregar geometria quando muda o ficheiro (STL ou STEP)
  useEffect(() => {
    setGeometry(null);
    if (!fileUrl) return undefined;
    let cancelled = false;
    setModelLoading(true);
    setUploadError('');
    (async () => {
      try {
        const res = await fetch(fileUrl);
        if (!res.ok) throw new Error('Não foi possível abrir o ficheiro.');
        const buffer = await res.arrayBuffer();
        const geo = IS_STEP(fileName) ? await parseStep(buffer) : new STLLoader().parse(buffer);
        geo.computeBoundingBox();
        const center = new Vector3();
        geo.boundingBox.getCenter(center);
        geo.translate(-center.x, -center.y, -center.z);
        geo.computeBoundingSphere();
        if (!cancelled) setGeometry(geo);
      } catch (err) {
        if (!cancelled) setUploadError(String(err.message || err));
      } finally {
        if (!cancelled) setModelLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fileUrl, fileName]);

  // cálculo quando muda geometria/parâmetros/quantidade
  useEffect(() => {
    if (!geometry) {
      setVolume(0);
      setWeight(0);
      setPrintTime(0);
      setDueDate(null);
      setB2bUnitPrice(0);
      setPrototypeUnitPrice(0);
      return;
    }

    const scale = IS_STEP(fileName) ? 1 : UNIT_SCALE[unit];
    const fullVol = calculateVolume(geometry, scale); // cm³ (volume real da malha)
    const infillVol = fullVol * (infill / 100);
    const weightG = infillVol * MATERIAL_DENSITY[material]; // g

    setVolume(infillVol);
    setWeight(weightG);

    // tempo (estimativa simples)
    const hours = infillVol / PRINT_SPEED[technology];
    setPrintTime(hours);
    setDueDate(dayjs().add(Math.ceil(hours), 'hour').format('DD/MM/YYYY HH:mm'));

    // preço base por unidade (sem mínimos)
    const baseUnit = (PRICE_PER_GRAM[material] || 1) * weightG;

    // B2B — mínimos:
    // 1–9 unidades => mínimo 10€ / unidade
    // 10+ unidades => sem mínimo
    const qty = Number(quantity) || 0;
    const b2b = (qty >= 10) ? baseUnit : Math.max(baseUnit, 10);
    setB2bUnitPrice(Number(b2b.toFixed(2)));

    // Protótipo: preço base B2B x5, mínimo 10 €
    const proto = Math.max(baseUnit * PROTOTYPE_MULTIPLIER, PROTOTYPE_MIN_PRICE);
    setPrototypeUnitPrice(Number(proto.toFixed(2)));
  }, [geometry, fileName, unit, material, technology, infill, layerHeight, quantity]);

  const handleFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setUploadError('');
    if (!FILE_REGEX.test(file.name)) {
      setUploadError('Apenas ficheiros .stl, .step ou .stp.');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setUploadError('O ficheiro excede 25 MB.');
      return;
    }
    setUploading(true);
    try {
      const res = await fetch('/.netlify/functions/getUploadUrl', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, size: file.size }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Falha ao preparar o envio.');
      const put = await fetch(data.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      if (!put.ok) throw new Error('Falha ao enviar o ficheiro.');
      setUnit('mm');
      setFileName(file.name);
      setFileUrl(data.fileUrl);
      setFileUuid(data.key);
    } catch (err) {
      setFileUrl(null);
      setFileUuid(null);
      setFileName('');
      setUploadError(String(err.message || err));
    } finally {
      setUploading(false);
    }
  };

  const handleOrder = async () => {
    if (!fileUuid) {
      alert('Por favor, carregue primeiro um ficheiro STL ou STEP.');
      return;
    }
    setSending(true);

    const qty = Math.max(1, Number(quantity) || 1);
    const totalPrice = (unitPrice * qty).toFixed(2);

    const payload = {
      file_url: fileUrl,
      file_uuid: fileUuid,
      fullName,
      nif,
      phone,
      email,
      material,
      technology,
      infill: `${infill}%`,
      layer_height: `${layerHeight} mm`,
      color,
      quantity: qty,
      order_type: orderType === 'prototype' ? 'Protótipo' : 'B2B',
      units: IS_STEP(fileName) ? 'STEP (mm)' : unit,
      volume: `${volume.toFixed(2)} cm³`,
      weight: `${(weight * qty).toFixed(1)} g`,
      print_time: `${(printTime * qty).toFixed(1)} h`,
      due_date: dueDate,
      unit_price: `€ ${unitPrice.toFixed(2)}`,
      total_price: `€ ${totalPrice}`,
      comment,
      // Interno (se quiser ver margens no e-mail/trello):
      internal_cost_unit: `€ ${((COST_PER_GRAM[material] ?? 0) * weight).toFixed(2)}`,
    };

    try {
      const res = await fetch('/.netlify/functions/sendOrder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      alert(data.message || 'Encomenda enviada!');
    } catch (err) {
      alert('Erro: ' + err);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-100" style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}>
      <div className="p-6 w-full max-w-5xl bg-white rounded shadow space-y-6">
        <h2 className="text-2xl font-bold text-center">Cálculo & Encomenda de Impressão 3D</h2>

        <div className="flex flex-col items-center">
          <p className="text-sm mb-2" style={{ color: '#9c9c9c' }}>
            Ficheiros STL ou STEP até 25&nbsp;MB
          </p>
          <input
            type="file"
            accept=".stl,.step,.stp"
            onChange={handleFile}
            disabled={uploading}
            className="text-sm"
          />
          {uploading && <p className="text-sm mt-2">A enviar ficheiro…</p>}
          {uploadError && <p className="text-sm mt-2 text-red-600">{uploadError}</p>}
        </div>

        {fileUrl && (
          <>
            {/* Dados de contacto */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
              <div>
                <label className="block font-medium">Nome completo:</label>
                <input
                  type="text"
                  value={fullName}
                  onChange={e => setFullName(e.target.value)}
                  className="w-full p-2 border rounded"
                  placeholder="O seu nome"
                  required
                />
              </div>
              <div>
                <label className="block font-medium">NIF:</label>
                <input
                  type="text"
                  value={nif}
                  onChange={e => setNif(e.target.value)}
                  className="w-full p-2 border rounded"
                  placeholder="Número de contribuinte"
                  required
                />
              </div>
              <div>
                <label className="block font-medium">Telemóvel:</label>
                <input
                  type="tel"
                  value={phone}
                  onChange={e => setPhone(e.target.value)}
                  className="w-full p-2 border rounded"
                  placeholder="Contacto"
                  required
                />
              </div>
              <div>
                <label className="block font-medium">E-mail:</label>
                <input
                  type="email"
                  value={email}
                  onChange={e => setEmail(e.target.value)}
                  className="w-full p-2 border rounded"
                  placeholder="nome@exemplo.pt"
                  required
                />
              </div>
            </div>

            {/* Formulário de cálculo */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 h-full">
              <div className="flex flex-col justify-between h-full">
                <div className="h-96 bg-gray-50 rounded overflow-hidden relative">
                  {modelLoading && (
                    <p className="absolute inset-0 flex items-center justify-center text-sm text-gray-500">
                      A carregar modelo…
                    </p>
                  )}
                  <Canvas>
                    <ambientLight intensity={0.6} />
                    <directionalLight position={[0, 10, 10]} intensity={1} />
                    {geometry && (
                      <Bounds fit clip margin={1.2}>
                        <Model geometry={geometry} color={color} />
                      </Bounds>
                    )}
                    <OrbitControls makeDefault enablePan enableZoom />
                  </Canvas>
                </div>
                <div className="flex-grow flex flex-col justify-end mt-4">
                  <label className="block font-medium">Observações:</label>
                  <textarea
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    className="w-full p-2 border rounded flex-grow"
                    placeholder="Alguma instrução especial?"
                  />
                </div>
              </div>

              <div className="space-y-4 flex flex-col h-full">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block font-medium">Tecnologia:</label>
                    <select
                      value={technology}
                      onChange={e => setTechnology(e.target.value)}
                      className="w-full p-2 border rounded"
                    >
                      {TECHNOLOGIES.map(t => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium">Material:</label>
                    <select
                      value={material}
                      onChange={e => setMaterial(e.target.value)}
                      className="w-full p-2 border rounded"
                    >
                      {MATERIALS[technology].map(m => (
                        <option key={m} value={m}>{m}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block font-medium">Preenchimento (%):</label>
                  <select
                    value={infill}
                    onChange={e => setInfill(Number(e.target.value))}
                    className="w-full p-2 border rounded"
                  >
                    {INFILL_OPTIONS.map(i => (
                      <option key={i} value={i}>{i}%</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-medium">Altura de camada (mm):</label>
                  <select
                    value={layerHeight}
                    onChange={e => setLayerHeight(Number(e.target.value))}
                    className="w-full p-2 border rounded"
                  >
                    {LAYER_HEIGHT_OPTIONS.map(lh => (
                      <option key={lh} value={lh}>{lh} mm</option>
                    ))}
                  </select>
                </div>

                {!IS_STEP(fileName) && (
                  <div>
                    <label className="block font-medium">Unidades do ficheiro STL:</label>
                    <select
                      value={unit}
                      onChange={e => setUnit(e.target.value)}
                      className="w-full p-2 border rounded"
                    >
                      <option value="mm">Milímetros (mm)</option>
                      <option value="in">Polegadas (in)</option>
                    </select>
                  </div>
                )}

                <div>
                  <label className="block font-medium">Cor:</label>
                  <input
                    type="color"
                    value={color}
                    onChange={e => setColor(e.target.value)}
                    className="w-16 h-10 border rounded"
                  />
                </div>

                <div className="bg-white p-4 rounded shadow space-y-2">
                  <h3 className="font-semibold">Detalhes de impressão & custo</h3>
                  <p>Volume: {volume.toFixed(2)} cm³</p>
                  <p>Peso: {weight.toFixed(1)} g</p>
                  <p>Tempo de impressão: {printTime.toFixed(1)} h</p>
                  {dueDate && <p>Conclusão prevista: {dueDate}</p>}
                  <p className="text-sm text-gray-600">Escolha o tipo de encomenda:</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <button
                      type="button"
                      onClick={() => setOrderType('b2b')}
                      className={`text-left p-3 rounded border-2 ${orderType === 'b2b' ? 'border-blue-600 bg-blue-50' : 'border-gray-200'}`}
                    >
                      <span className="block font-semibold">Produção (B2B)</span>
                      <span className="block text-lg font-bold">€ {b2bUnitPrice.toFixed(2)} / un.</span>
                      <span className="block text-xs text-gray-600">Total: € {(b2bUnitPrice * (Number(quantity) || 1)).toFixed(2)}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setOrderType('prototype')}
                      className={`text-left p-3 rounded border-2 ${orderType === 'prototype' ? 'border-blue-600 bg-blue-50' : 'border-gray-200'}`}
                    >
                      <span className="block font-semibold">Protótipo</span>
                      <span className="block text-lg font-bold">€ {prototypeUnitPrice.toFixed(2)} / un.</span>
                      <span className="block text-xs text-gray-600">Total: € {(prototypeUnitPrice * (Number(quantity) || 1)).toFixed(2)}</span>
                    </button>
                  </div>
                  {/* Se quiser ver margem estimada internamente, pode descomentar:
                  <p className="text-xs text-gray-500">
                    Estimativa de custo (interno): € {((COST_PER_GRAM[material] ?? 0) * weight).toFixed(2)}
                  </p>
                  */}
                </div>

                <div>
                  <label className="block font-medium">Quantidade:</label>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={quantity}
                    onChange={e => setQuantity(Math.max(1, Number(e.target.value) || 1))}
                    className="w-full p-2 border rounded"
                  />
                  <p className="text-sm text-gray-600 mt-1">
                   Para encomendas de 20 ou mais artigos, aplicam-se descontos.
                  </p>
                </div>

                <button
                  onClick={handleOrder}
                  disabled={sending}
                  className="mt-4 w-full bg-blue-600 text-white p-3 rounded shadow"
                >
                  {sending ? 'A enviar…' : 'Enviar encomenda'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
