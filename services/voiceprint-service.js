// services/voiceprint-service.js
// Local offline speaker diarization & persistent voiceprint memory (zero raw audio retention).
// Only stores normalized 192-dim CAM++ mathematical embeddings in <dataRoot>/global/voiceprints.json.

const fs = require('fs');
const path = require('path');
const os = require('os');

const SPEAKER_COLORS = [
  '#2563eb', // Blue
  '#7c3aed', // Violet
  '#059669', // Emerald
  '#ea580c', // Orange
  '#db2777', // Pink
  '#0891b2', // Cyan
  '#b45309', // Amber
  '#4f46e5', // Indigo
];

// Strict conservative thresholds ("prefer unlabeled over mislabeled")
const SAVED_MATCH_THRESHOLD = 0.70;       // High confidence required to tag a remembered person's name
const SAVED_MARGIN_THRESHOLD = 0.07;      // Best saved speaker must beat runner-up by this margin
const SESSION_MATCH_THRESHOLD = 0.68;     // Match an existing temporary speaker in this meeting
const UNKNOWN_SEPARATION_MAX = 0.52;      // Only spawn a new temp speaker if clearly distinct from saved speakers
const HIGH_CONF_UPDATE_THRESHOLD = 0.80;  // Only adapt saved voiceprint when near-certain
const EXEMPLAR_MIN_CENTROID_SIM = 0.76;   // Never store an exemplar far from the speaker's centroid
const EXEMPLAR_DIVERSITY_THRESHOLD = 0.90;
const MAX_EXEMPLARS = 5;
const MIN_AUDIO_SEC_IDENTIFY = 1.4;       // Too-short clips are unreliable -> leave unlabeled
const MIN_AUDIO_SEC_NEW_SPEAKER = 2.2;    // Require longer clean speech before creating a new temp speaker
const MIN_AUDIO_SEC_ADAPT = 2.5;

// In-memory state for the current meeting session
const sessionSpeakers = new Map(); // id -> speaker object
let lastSpeakerId = null;
let colorCursor = 0;

function getSpeakerModelPath() {
  if (process.env.MEETING_COPILOT_SPEAKER_MODEL) {
    return process.env.MEETING_COPILOT_SPEAKER_MODEL;
  }
  return path.join(
    os.homedir(),
    '.cache',
    'meeting-copilot',
    'models',
    '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'
  );
}

function hasSpeakerModel() {
  try {
    const p = getSpeakerModelPath();
    return fs.existsSync(p) && fs.statSync(p).size > 1000000;
  } catch {
    return false;
  }
}

function getVoiceprintsFile(dataRoot) {
  return path.join(dataRoot, 'global', 'voiceprints.json');
}

function normalizeVec(vec) {
  if (!Array.isArray(vec) || vec.length === 0) return null;
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]) || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm < 1e-8) return null;
  const out = new Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    out[i] = Math.round(((Number(vec[i]) || 0) / norm) * 1e6) / 1e6;
  }
  return out;
}

function cosineSim(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

function scoreSpeaker(emb, spk) {
  const centroidSim = cosineSim(emb, spk.embedding);
  if (!Array.isArray(spk.exemplars) || spk.exemplars.length === 0) {
    return { score: centroidSim, centroidSim };
  }
  let sum = 0;
  let valid = 0;
  for (const ex of spk.exemplars) {
    const s = cosineSim(emb, ex);
    if (s > -1) {
      sum += s;
      valid++;
    }
  }
  const avgExSim = valid > 0 ? sum / valid : centroidSim;
  // Blend centroid (70%) + average exemplar (30%) so a single outlier can never hijack the speaker bucket
  return {
    score: centroidSim * 0.7 + avgExSim * 0.3,
    centroidSim,
  };
}

function mergeEmbeddings(embA, countA, embB, countB) {
  const wA = Math.min(Math.max(1, countA || 1), 25);
  const wB = Math.min(Math.max(1, countB || 1), 25);
  const merged = new Array(embA.length);
  for (let i = 0; i < embA.length; i++) {
    merged[i] = embA[i] * wA + embB[i] * wB;
  }
  return normalizeVec(merged) || embA;
}

function appendExemplarIfPure(exemplars, centroid, emb) {
  // Reject any vector that drifts too far from the speaker's core centroid
  if (centroid && cosineSim(emb, centroid) < EXEMPLAR_MIN_CENTROID_SIM) {
    return Array.isArray(exemplars) ? [...exemplars] : [];
  }
  const list = Array.isArray(exemplars) ? [...exemplars] : [];
  let maxSim = -1;
  for (const ex of list) {
    const s = cosineSim(emb, ex);
    if (s > maxSim) maxSim = s;
  }
  if (maxSim < EXEMPLAR_DIVERSITY_THRESHOLD) {
    list.push(emb);
    if (list.length > MAX_EXEMPLARS) {
      list.shift();
    }
  }
  return list;
}

function pickNextColor(usedColors = new Set()) {
  for (let i = 0; i < SPEAKER_COLORS.length; i++) {
    const c = SPEAKER_COLORS[(colorCursor + i) % SPEAKER_COLORS.length];
    if (!usedColors.has(c)) {
      colorCursor = (colorCursor + i + 1) % SPEAKER_COLORS.length;
      return c;
    }
  }
  const c = SPEAKER_COLORS[colorCursor % SPEAKER_COLORS.length];
  colorCursor = (colorCursor + 1) % SPEAKER_COLORS.length;
  return c;
}

function loadStore(dataRoot) {
  const file = getVoiceprintsFile(dataRoot);
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (raw && Array.isArray(raw.speakers)) {
        return {
          version: raw.version || 1,
          updatedAt: raw.updatedAt || new Date().toISOString(),
          speakers: raw.speakers.filter((s) => s && s.id && s.name && Array.isArray(s.embedding)),
        };
      }
    }
  } catch {
    // Ignore corrupted store and re-initialize
  }
  return { version: 1, updatedAt: new Date().toISOString(), speakers: [] };
}

function saveStore(dataRoot, store) {
  const file = getVoiceprintsFile(dataRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    speakers: store.speakers,
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf-8');
  return payload;
}

function toPublicSummary(spk, saved) {
  return {
    id: spk.id,
    name: spk.name,
    color: spk.color || '#2563eb',
    saved: Boolean(saved),
    sampleCount: spk.sampleCount || 1,
    utterances: spk.utterances || 0,
    createdAt: spk.createdAt || '',
    lastSeenAt: spk.lastSeenAt || '',
  };
}

function getLists(dataRoot) {
  const store = loadStore(dataRoot);
  const savedMap = new Map(store.speakers.map((s) => [s.id, s]));

  // Sync any renamed/saved speaker info into active session view
  for (const [id, sess] of sessionSpeakers.entries()) {
    if (savedMap.has(id)) {
      const sv = savedMap.get(id);
      sess.name = sv.name;
      sess.color = sv.color;
      sess.saved = true;
      sess.sampleCount = sv.sampleCount;
    }
  }

  const sessionList = Array.from(sessionSpeakers.values()).map((s) =>
    toPublicSummary(s, savedMap.has(s.id) || s.saved)
  );
  const savedList = store.speakers
    .slice()
    .sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')))
    .map((s) => toPublicSummary(s, true));

  return {
    sessionSpeakers: sessionList,
    savedSpeakers: savedList,
    modelReady: hasSpeakerModel(),
    storePath: getVoiceprintsFile(dataRoot),
  };
}

function nextAnonymousName() {
  const used = new Set();
  for (const s of sessionSpeakers.values()) {
    const m = /^说话人(\d+)$/.exec(s.name || '');
    if (m) used.add(Number(m[1]));
  }
  let n = 1;
  while (used.has(n)) n++;
  return `说话人${n}`;
}

/**
 * Identify speaker conservatively from a normalized embedding vector and effective speech duration.
 * Policy: if uncertain (short clip, gray-zone similarity, or close tie), return speaker: null so no wrong name is printed.
 */
function identify(dataRoot, rawEmbedding, audioSec = 0) {
  const emb = normalizeVec(rawEmbedding);
  const nowIso = new Date().toISOString();

  // Short or missing voiceprint: never guess or blindly inherit previous speaker
  if (!emb || audioSec < MIN_AUDIO_SEC_IDENTIFY) {
    return { speaker: null, confidence: 0, isNew: false, ...getLists(dataRoot) };
  }

  const store = loadStore(dataRoot);
  const savedMap = new Map(store.speakers.map((s) => [s.id, s]));

  // Score all saved speakers and track both best and runner-up for margin verification
  let bestSaved = null;
  let bestSavedScore = -1;
  let bestSavedCentroid = -1;
  let secondSavedScore = -1;
  for (const sv of store.speakers) {
    const { score, centroidSim } = scoreSpeaker(emb, sv);
    if (score > bestSavedScore) {
      secondSavedScore = bestSavedScore;
      bestSavedScore = score;
      bestSavedCentroid = centroidSim;
      bestSaved = sv;
    } else if (score > secondSavedScore) {
      secondSavedScore = score;
    }
  }

  // Score all active session temporary speakers
  let bestTemp = null;
  let bestTempScore = -1;
  let bestTempCentroid = -1;
  let secondTempScore = -1;
  for (const sess of sessionSpeakers.values()) {
    if (savedMap.has(sess.id)) continue;
    const { score, centroidSim } = scoreSpeaker(emb, sess);
    if (score > bestTempScore) {
      secondTempScore = bestTempScore;
      bestTempScore = score;
      bestTempCentroid = centroidSim;
      bestTemp = sess;
    } else if (score > secondTempScore) {
      secondTempScore = score;
    }
  }

  const savedMarginOk = store.speakers.length < 2 || bestSavedScore - secondSavedScore >= SAVED_MARGIN_THRESHOLD;
  const savedConfident =
    bestSaved &&
    bestSavedScore >= SAVED_MATCH_THRESHOLD &&
    bestSavedCentroid >= SAVED_MATCH_THRESHOLD - 0.02 &&
    savedMarginOk;

  const tempMarginOk = secondTempScore < 0 || bestTempScore - secondTempScore >= 0.06;
  const tempConfident =
    bestTemp &&
    bestTempScore >= SESSION_MATCH_THRESHOLD &&
    bestTempCentroid >= SESSION_MATCH_THRESHOLD - 0.02 &&
    tempMarginOk;

  // 1. High-confidence match to a remembered permanent speaker
  if (savedConfident && (!tempConfident || bestSavedScore >= bestTempScore)) {
    const veryConfidentForAdapt =
      bestSavedCentroid >= HIGH_CONF_UPDATE_THRESHOLD &&
      audioSec >= MIN_AUDIO_SEC_ADAPT &&
      (store.speakers.length < 2 || bestSavedScore - secondSavedScore >= 0.12);
    if (veryConfidentForAdapt) {
      bestSaved.embedding = mergeEmbeddings(bestSaved.embedding, bestSaved.sampleCount, emb, 1);
      bestSaved.exemplars = appendExemplarIfPure(bestSaved.exemplars, bestSaved.embedding, emb);
      bestSaved.sampleCount = (bestSaved.sampleCount || 1) + 1;
    }
    bestSaved.lastSeenAt = nowIso;
    saveStore(dataRoot, store);

    let sess = sessionSpeakers.get(bestSaved.id);
    if (!sess) {
      sess = { ...bestSaved, saved: true, utterances: 1 };
      sessionSpeakers.set(bestSaved.id, sess);
    } else {
      sess.name = bestSaved.name;
      sess.color = bestSaved.color;
      sess.embedding = bestSaved.embedding;
      sess.exemplars = bestSaved.exemplars;
      sess.sampleCount = bestSaved.sampleCount;
      sess.utterances = (sess.utterances || 0) + 1;
      sess.lastSeenAt = nowIso;
      sess.saved = true;
    }
    lastSpeakerId = bestSaved.id;
    return {
      speaker: toPublicSummary(sess, true),
      confidence: Math.round(bestSavedScore * 1000) / 1000,
      isNew: false,
      ...getLists(dataRoot),
    };
  }

  // 2. High-confidence match to an existing temporary speaker in this meeting
  if (tempConfident && bestSavedScore < SAVED_MATCH_THRESHOLD) {
    if (bestTempCentroid >= 0.78 && audioSec >= 2.0) {
      bestTemp.embedding = mergeEmbeddings(bestTemp.embedding, bestTemp.sampleCount, emb, 1);
      bestTemp.exemplars = appendExemplarIfPure(bestTemp.exemplars, bestTemp.embedding, emb);
      bestTemp.sampleCount = (bestTemp.sampleCount || 1) + 1;
    }
    bestTemp.utterances = (bestTemp.utterances || 0) + 1;
    bestTemp.lastSeenAt = nowIso;
    lastSpeakerId = bestTemp.id;
    return {
      speaker: toPublicSummary(bestTemp, false),
      confidence: Math.round(bestTempScore * 1000) / 1000,
      isNew: false,
      ...getLists(dataRoot),
    };
  }

  // 3. Gray zone (could be an existing speaker speaking softly/off-axis, or clip not long enough):
  // Leave speaker unlabeled rather than mislabeling or spawning bogus speakers!
  const clearlyDistinctFromSaved = !bestSaved || bestSavedScore < UNKNOWN_SEPARATION_MAX;
  const clearlyDistinctFromTemp = !bestTemp || bestTempScore < UNKNOWN_SEPARATION_MAX;
  if (audioSec < MIN_AUDIO_SEC_NEW_SPEAKER || !clearlyDistinctFromSaved || !clearlyDistinctFromTemp) {
    return {
      speaker: null,
      confidence: Math.round(Math.max(bestSavedScore, bestTempScore, 0) * 1000) / 1000,
      isNew: false,
      ...getLists(dataRoot),
    };
  }

  // 4. Clean, long speech clearly distinct from all known speakers -> create a new temporary speaker
  const usedColors = new Set([
    ...store.speakers.map((s) => s.color),
    ...Array.from(sessionSpeakers.values()).map((s) => s.color),
  ]);
  const newId = `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const newSpk = {
    id: newId,
    name: nextAnonymousName(),
    color: pickNextColor(usedColors),
    saved: false,
    embedding: emb,
    exemplars: [emb],
    sampleCount: 1,
    utterances: 1,
    createdAt: nowIso,
    lastSeenAt: nowIso,
  };
  sessionSpeakers.set(newId, newSpk);
  lastSpeakerId = newId;

  return {
    speaker: toPublicSummary(newSpk, false),
    confidence: Math.round(Math.max(bestSavedScore, bestTempScore, 0) * 1000) / 1000,
    isNew: true,
    ...getLists(dataRoot),
  };
}

/**
 * Rename a speaker (session or saved).
 * - Automatically persists temporary speakers into permanent voiceprints.json.
 * - If another saved speaker already has the exact same newName, merges voiceprints automatically.
 */
function rename(dataRoot, speakerId, rawNewName) {
  const newName = String(rawNewName || '').trim();
  if (!newName) throw new Error('说话人姓名不能为空');

  const store = loadStore(dataRoot);
  const nowIso = new Date().toISOString();

  const savedIdx = store.speakers.findIndex((s) => s.id === speakerId);
  const sessSpk = sessionSpeakers.get(speakerId);

  if (savedIdx === -1 && !sessSpk) {
    throw new Error('未找到对应的说话人记录');
  }

  const source = savedIdx !== -1 ? store.speakers[savedIdx] : sessSpk;
  const oldName = source.name;

  // Check if another permanent speaker already owns this exact name -> auto-merge!
  const existingTarget = store.speakers.find((s) => s.id !== speakerId && s.name === newName);

  if (existingTarget) {
    existingTarget.embedding = mergeEmbeddings(
      existingTarget.embedding,
      existingTarget.sampleCount,
      source.embedding,
      source.sampleCount
    );
    for (const ex of source.exemplars || [source.embedding]) {
      existingTarget.exemplars = appendExemplarIfPure(existingTarget.exemplars, existingTarget.embedding, ex);
    }
    existingTarget.sampleCount = (existingTarget.sampleCount || 1) + (source.sampleCount || 1);
    existingTarget.lastSeenAt = nowIso;

    if (savedIdx !== -1) {
      store.speakers.splice(savedIdx, 1);
    }
    saveStore(dataRoot, store);

    // Update session map
    const addedUtterances = sessSpk ? sessSpk.utterances || 0 : 0;
    if (sessSpk) sessionSpeakers.delete(speakerId);

    if (sessionSpeakers.has(existingTarget.id)) {
      const targetSess = sessionSpeakers.get(existingTarget.id);
      targetSess.embedding = existingTarget.embedding;
      targetSess.exemplars = existingTarget.exemplars;
      targetSess.sampleCount = existingTarget.sampleCount;
      targetSess.utterances = (targetSess.utterances || 0) + addedUtterances;
      targetSess.lastSeenAt = nowIso;
    } else if (addedUtterances > 0) {
      sessionSpeakers.set(existingTarget.id, {
        ...existingTarget,
        saved: true,
        utterances: addedUtterances,
      });
    }
    if (lastSpeakerId === speakerId) lastSpeakerId = existingTarget.id;

    return {
      ok: true,
      oldName,
      newName,
      speakerId,
      finalSpeakerId: existingTarget.id,
      merged: true,
      ...getLists(dataRoot),
    };
  }

  // No name collision: either rename existing saved speaker, or promote session speaker to saved
  if (savedIdx !== -1) {
    store.speakers[savedIdx].name = newName;
    store.speakers[savedIdx].lastSeenAt = nowIso;
    saveStore(dataRoot, store);

    if (sessSpk) {
      sessSpk.name = newName;
      sessSpk.lastSeenAt = nowIso;
    }
    return {
      ok: true,
      oldName,
      newName,
      speakerId,
      finalSpeakerId: speakerId,
      merged: false,
      ...getLists(dataRoot),
    };
  }

  // Promote temporary session speaker -> permanent saved voiceprint
  const permId = `vp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const permRecord = {
    id: permId,
    name: newName,
    color: sessSpk.color,
    embedding: sessSpk.embedding,
    exemplars: sessSpk.exemplars || [sessSpk.embedding],
    sampleCount: sessSpk.sampleCount || 1,
    createdAt: sessSpk.createdAt || nowIso,
    lastSeenAt: nowIso,
  };
  store.speakers.push(permRecord);
  saveStore(dataRoot, store);

  sessionSpeakers.delete(speakerId);
  sessionSpeakers.set(permId, {
    ...permRecord,
    saved: true,
    utterances: sessSpk.utterances || 1,
  });
  if (lastSpeakerId === speakerId) lastSpeakerId = permId;

  return {
    ok: true,
    oldName,
    newName,
    speakerId,
    finalSpeakerId: permId,
    merged: false,
    ...getLists(dataRoot),
  };
}

/**
 * Merge sourceId into targetId (combines voiceprint vectors & sample counts).
 */
function merge(dataRoot, sourceId, targetId) {
  if (!sourceId || !targetId || sourceId === targetId) {
    throw new Error('请选择两个不同的说话人进行合并');
  }
  const store = loadStore(dataRoot);
  const targetSaved = store.speakers.find((s) => s.id === targetId);
  const targetSess = sessionSpeakers.get(targetId);
  const target = targetSaved || targetSess;
  if (!target) throw new Error('未找到目标说话人');

  // If target is already saved, simply reuse rename(sourceId, target.name) to merge cleanly
  if (targetSaved) {
    return rename(dataRoot, sourceId, targetSaved.name);
  }

  // Both are session-only temporary speakers
  const srcSess = sessionSpeakers.get(sourceId);
  if (!srcSess) throw new Error('未找到待合并的说话人');

  const oldName = srcSess.name;
  targetSess.embedding = mergeEmbeddings(
    targetSess.embedding,
    targetSess.sampleCount,
    srcSess.embedding,
    srcSess.sampleCount
  );
  for (const ex of srcSess.exemplars || [srcSess.embedding]) {
    targetSess.exemplars = appendExemplarIfPure(targetSess.exemplars, targetSess.embedding, ex);
  }
  targetSess.sampleCount = (targetSess.sampleCount || 1) + (srcSess.sampleCount || 1);
  targetSess.utterances = (targetSess.utterances || 0) + (srcSess.utterances || 0);
  targetSess.lastSeenAt = new Date().toISOString();

  sessionSpeakers.delete(sourceId);
  if (lastSpeakerId === sourceId) lastSpeakerId = targetId;

  return {
    ok: true,
    oldName,
    newName: targetSess.name,
    speakerId: sourceId,
    finalSpeakerId: targetId,
    merged: true,
    ...getLists(dataRoot),
  };
}

function remove(dataRoot, speakerId) {
  const store = loadStore(dataRoot);
  const idx = store.speakers.findIndex((s) => s.id === speakerId);
  let removedName = '';
  if (idx !== -1) {
    removedName = store.speakers[idx].name;
    store.speakers.splice(idx, 1);
    saveStore(dataRoot, store);
  }
  if (sessionSpeakers.has(speakerId)) {
    const sess = sessionSpeakers.get(speakerId);
    if (!removedName) removedName = sess.name;
    if (idx !== -1) {
      // Keep in current meeting as unsaved if still referenced, or remove cleanly
      sessionSpeakers.delete(speakerId);
    } else {
      sessionSpeakers.delete(speakerId);
    }
  }
  if (lastSpeakerId === speakerId) lastSpeakerId = null;

  return {
    ok: true,
    removedName,
    ...getLists(dataRoot),
  };
}

function resetSession(dataRoot) {
  sessionSpeakers.clear();
  lastSpeakerId = null;
  return { ok: true, ...getLists(dataRoot) };
}

module.exports = {
  getSpeakerModelPath,
  hasSpeakerModel,
  getVoiceprintsFile,
  identify,
  list: getLists,
  rename,
  merge,
  remove,
  resetSession,
};
