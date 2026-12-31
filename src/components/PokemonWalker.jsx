import React, { useState, useEffect, useRef, useCallback } from 'react';
// styled fork — the stock xlsx build silently drops cell styling on write
import * as XLSX from 'xlsx-js-style';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';
import '../styles/pokemon-walker.css';

// ─── Constants ───────────────────────────────────────────────────────────────

// Growth caps. stepHistory was the only capped list at 365, which silently
// dropped days the Monthly Steps log and the Excel export read from. A step
// entry is ~36 bytes, so 5000 days is ~180KB against a ~5MB budget — the real
// consumer is challengeLog, which grows per action rather than per day.
const MAX_STEP_HISTORY = 5000;     // ~13 years
const MAX_CHALLENGE_LOG = 3000;    // ~285KB

const LS_KEY = 'fw_pokemon_walker';
// snapshot of the last save that loaded and parsed cleanly, so a truncated or
// corrupt primary write cannot reset months of progress to a fresh save
const LS_BACKUP_KEY = 'fw_pokemon_walker_backup';

const PACK_COSTS = { common: 5000, rare: 10000, epic: 20000 };

// ─── Loan constants ───────────────────────────────────────────────────────────
const LOAN_BASE           = 50_000;
const LOAN_PENALTY        = 50_000;
const LOAN_DAILY_REQ      = 3_000;
const LOAN_REPAY_DAYS     = 10;
const LOAN_PREVIEW_WINDOW = 20_000;

// ─── Egg constants ────────────────────────────────────────────────────────────
// the vault must actually hold this much — it is spent on claim, so eggs
// compete with milestones for the same banked steps
const EGG_BASE            = 10_000;

function eggTier(_index) {
  return 'common';
}

function initEgg(vaultBaseline = 0) {
  return {
    index: 0,
    vaultBaseline,
    status: 'waiting',     // waiting | available
    tier: null,
    availableUntil: null,
  };
}

// ─── Debt Trap constants ──────────────────────────────────────────────────────
const DT_FACTIONS = [
  'The Eastern Consortium', 'The Iron Peninsula', 'The Northern Accord',
  'The Pacific Syndicate', 'The Southern Coalition', 'The Amber Alliance',
  'The Steel Dominion', 'The Crimson Republic',
];

function dtRand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function generateDebtTrap(index, defaultCount) {
  const dailyTarget = Math.min(
    Math.max(5000 + index * 400 + dtRand(-500, 500) + defaultCount * 2000, 3000),
    15000
  );
  const duration = Math.min(Math.max(10 + Math.floor(index / 2) + dtRand(-2, 2), 8), 30);
  const compoundRate = index < 5 ? 1 : 2;

  const reward = { common: 0, rare: 0, epic: 0, vaultBonus: 0 };
  if (index <= 1) {
    reward.common = dtRand(1, 3); reward.rare = dtRand(1, 2);
    reward.vaultBonus = dtRand(1, 3) * 1000;
  } else if (index <= 3) {
    reward.rare = dtRand(2, 3); reward.epic = dtRand(1, 2);
    reward.vaultBonus = dtRand(3, 6) * 1000;
  } else if (index <= 5) {
    reward.epic = dtRand(3, 5);
    reward.vaultBonus = dtRand(5, 10) * 1000;
  } else {
    reward.epic = dtRand(4, 7);
    reward.vaultBonus = dtRand(8, 15) * 1000;
  }

  return {
    index,
    defaultCount,
    status: 'available',
    faction: DT_FACTIONS[Math.floor(Math.random() * DT_FACTIONS.length)],
    dailyTarget,
    duration,
    compoundRate,
    reward,
    hasVaultMultiplier: index >= 3,
    hasLegendaryCompanion: index >= 5,
    collateralUid: null,
    legendaryCompanionUid: null,
    daysCompleted: 0,
    daysCompounded: 0,
    missedDays: 0,
    lastPaidDate: null,
    startDate: null,
  };
}

function initDebtTrap() { return generateDebtTrap(0, 0); }

// ─── Fasting Challenge Presets ─────────────────────────────────────────────

const FASTING_PRESETS = {
  easy: [
    { hours: 10, days: 10, graceDays: 1,
      reward: { type: 'pack', packTier: 'common', count: 1, label: '1× Common Pack' },
      penalty: { type: 'buddyReset', label: 'Buddy steps reset to 0' } },
    { hours: 8, days: 30, graceDays: 1,
      reward: { type: 'buddySteps', amount: 5000, label: '+5,000 Buddy Steps' },
      penalty: { type: 'buddyFreeze', days: 10, label: 'Buddy locked for 10 days' } },
    { hours: 12, days: 8, graceDays: 1,
      reward: { type: 'pack', packTier: 'common', count: 1, label: '1× Common Pack' },
      penalty: { type: 'buddyFreeze', days: 5, label: 'Buddy locked for 5 days' } },
  ],
  medium: [
    { hours: 14, days: 8, graceDays: 1,
      reward: { type: 'pack', packTier: 'rare', count: 4, label: '4× Rare Packs' },
      penalty: { type: 'releasePokemon', tier: 'rare', count: 2, label: '2 Rare Pokémon released' } },
    { hours: 12, days: 15, graceDays: 1,
      reward: { type: 'pack', packTier: 'epic', count: 2, label: '2× Epic Packs' },
      penalty: { type: 'releasePokemon', tier: 'common', count: 5, label: '5 Common Pokémon released' } },
  ],
  hard: [
    { hours: 16, days: 30, graceDays: 1,
      reward: { type: 'pack', packTier: 'epic', count: 10, label: '10× Epic Packs' },
      penalty: { type: 'hardFail', label: 'Buddy loses all steps + Buddy frozen 30 days + 5 Common Pokémon released' },
      bonusReward: { label: '3 free evolutions (PC) + 5× Common + 1× Rare + 1× Epic Pack', freeEvolutions: 3, packs: { common: 5, rare: 1, epic: 1 } } },
  ],
};

function generateFastingChallenge(tier) {
  const opts = FASTING_PRESETS[tier];
  return opts[Math.floor(Math.random() * opts.length)];
}

function applyFastingPenalty(state, penalty) {
  const vaultFreeze3 = s => ({ ...s, vaultFrozenUntil: Date.now() + 3 * 24 * 60 * 60 * 1000 });
  function applyOne(s, type, p) {
    if (type === 'loseBuddySteps') {
      if (s.buddy) return { ...s, pokemon: s.pokemon.map(pk => pk.uid === s.buddy ? { ...pk, buddySteps: Math.max(0, (pk.buddySteps || 0) - p.amount) } : pk) };
      return vaultFreeze3(s);
    }
    if (type === 'buddyReset') {
      if (s.buddy) return { ...s, pokemon: s.pokemon.map(pk => pk.uid === s.buddy ? { ...pk, buddySteps: 0 } : pk) };
      return vaultFreeze3(s);
    }
    if (type === 'buddyFreeze') {
      const until = addDays(todayString(), p.days);
      return { ...s, fasting: { ...s.fasting, frozenPokemon: { until, reason: 'buddy' } } };
    }
    if (type === 'releasePokemon') {
      const eligible = s.pokemon.filter(pk => pk.packTier === p.tier && !pk.onTeam && pk.uid !== s.buddy);
      const toRemove = new Set(eligible.slice(0, p.count).map(pk => pk.uid));
      return { ...s, pokemon: s.pokemon.filter(pk => !toRemove.has(pk.uid)) };
    }
    if (type === 'hardFail') {
      let ns = s;
      if (ns.buddy) ns = { ...ns, pokemon: ns.pokemon.map(pk => pk.uid === ns.buddy ? { ...pk, buddySteps: 0 } : pk) };
      ns = { ...ns, vaultFrozenUntil: Date.now() + 30 * 24 * 60 * 60 * 1000 };
      const eligible = ns.pokemon.filter(pk => pk.packTier === 'common' && !pk.onTeam && pk.uid !== ns.buddy);
      const toRemove = new Set(eligible.slice(0, 5).map(pk => pk.uid));
      ns = { ...ns, pokemon: ns.pokemon.filter(pk => !toRemove.has(pk.uid)) };
      return ns;
    }
    return s;
  }

  if (penalty.type === 'combo') {
    let s = state;
    for (const partType of penalty.parts) s = applyOne(s, partType, penalty);
    return s;
  }
  return applyOne(state, penalty.type, penalty);
}

function initFasting() {
  return {
    unlockedTiers: ['easy'],
    completedTiers: [],
    active: null,
    frozenPokemon: null,
  };
}

// ─── Sugar Control ────────────────────────────────────────────────────────

function generateSugarChallenge(tier) {
  if (tier === 'easy')   return { days: 7, window: 8, limitGrams: 50 };
  if (tier === 'medium') return { days: 7, window: 8, limitGrams: 25 };
  if (tier === 'hard')   return { days: 7, window: 8, limitGrams: 12.5 };
  return { days: 7, window: 8, limitGrams: 50 };
}

function generateSugarReward(tier) {
  if (tier === 'easy')   return { type: 'combo', buddySteps: 6000,  packs: { common: 3 }, label: '+6,000 Buddy Steps + 3× Common Packs' };
  if (tier === 'medium') return { type: 'combo', buddySteps: 12000, packs: { rare: 3 },   label: '+12,000 Buddy Steps + 3× Rare Packs' };
  if (tier === 'hard')   return { type: 'combo', buddySteps: 30000, packs: { epic: 3 },   label: '+30,000 Buddy Steps + 3× Epic Packs' };
  return { type: 'combo', buddySteps: 6000, packs: { common: 3 }, label: '+6,000 Buddy Steps + 3× Common Packs' };
}

function generateSugarPenalty(tier) {
  if (tier === 'easy')   return { type: 'loseBuddyStepsPct', pct: 0.5, label: 'Buddy loses 50% of its steps' };
  if (tier === 'medium') return { type: 'buddyReset', label: 'Buddy loses all steps' };
  if (tier === 'hard')   return { type: 'combo', parts: ['buddyReset', 'buddyFreeze'], days: 7, label: 'Buddy loses all steps + frozen for 7 days' };
  return { type: 'buddyReset', label: 'Buddy loses all steps' };
}

function applySugarPenalty(state, penalty) {
  const vaultFreeze3 = s => ({ ...s, vaultFrozenUntil: Date.now() + 3 * 24 * 60 * 60 * 1000 });
  function applyOne(s, type, p) {
    if (type === 'loseBuddySteps') {
      if (s.buddy) return { ...s, pokemon: s.pokemon.map(pk => pk.uid === s.buddy ? { ...pk, buddySteps: Math.max(0, (pk.buddySteps || 0) - p.amount) } : pk) };
      return vaultFreeze3(s);
    }
    if (type === 'loseBuddyStepsPct') {
      if (s.buddy) return { ...s, pokemon: s.pokemon.map(pk => pk.uid === s.buddy ? { ...pk, buddySteps: Math.floor((pk.buddySteps || 0) * (1 - p.pct)) } : pk) };
      return vaultFreeze3(s);
    }
    if (type === 'buddyReset') {
      if (s.buddy) return { ...s, pokemon: s.pokemon.map(pk => pk.uid === s.buddy ? { ...pk, buddySteps: 0 } : pk) };
      return vaultFreeze3(s);
    }
    if (type === 'buddyFreeze') {
      const until = addDays(todayString(), p.days);
      return { ...s, sugar: { ...s.sugar, frozenPokemon: { until, reason: 'buddy' } } };
    }
    return s;
  }
  if (penalty.type === 'combo') {
    let s = state;
    for (const partType of penalty.parts) s = applyOne(s, partType, penalty);
    return s;
  }
  return applyOne(state, penalty.type, penalty);
}

function initSugar() {
  return { unlockedTiers: ['easy'], completedTiers: [], active: null, frozenPokemon: null };
}

function initWeight() {
  return { lastKg: null, lastChangeDate: null, history: [] };
}

function initWater() {
  // history keeps a per-day total so a past day can be read back. Without it the
  // card held only todayMl, and anything not captured before midnight was gone.
  return { todayMl: 0, todayDate: null, streak: 0, lastStreakDate: null, pendingReward: null, milestonesCleared: 0, history: [] };
}

// Upsert a day's running total, newest first.
function waterHistoryWith(history, date, ml) {
  const rest = (history || []).filter(e => e.date !== date);
  return [{ date, ml }, ...rest].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, MAX_STEP_HISTORY);
}

function calcBollinger(history, window = 7) {
  if (!history || history.length < window) return null;
  const recent = history.slice(-window).map(e => e.kg);
  const mean = recent.reduce((a, b) => a + b, 0) / window;
  const std = Math.sqrt(recent.reduce((a, b) => a + (b - mean) ** 2, 0) / window);
  return { middle: +mean.toFixed(2), upper: +(mean + 2 * std).toFixed(2), lower: +(mean - 2 * std).toFixed(2) };
}

function initWifeChallenge() {
  return { logs: {}, claimedMonths: [], defeatedMonths: [] };
}

const WEDDING_DATE = '2027-01-18';
const WEDDING_GOAL_KG = 88;

const RN_DATE = '2026-08-29';
const RN_GOAL_KG = 98;

const PRUDHVI_DATE = '2026-09-05';
const PRUDHVI_GOAL_KG = 97;

const PRUDHVI_WEDDING_DATE = '2026-11-14';
const PRUDHVI_WEDDING_GOAL_KG = 94;

const SINGAPORE_DATE = '2026-10-12';
const SINGAPORE_GOAL_KG = 96;
const SINGAPORE_DATE_LABEL = 'Oct 12, 2026';

// November 2026: hit the step goal on at least REQUIRED of the month's days.
// Auto-tracked from stepHistory — nothing to log by hand.
// ─── December 2026: a spread of step days, nested ────────────────────────
// A day counts toward every tier it clears, so a 15k day is also a 13k, a 10k
// and an 8k. Twelve qualifying days in total, shaped by the harder tiers.
// The lowest weigh-in dated on or before the deadline, and whether it cleared
// the target. Derived from the log, so correcting a bad reading re-decides it.
function weightGoalState(state, today) {
  const hist = (state.weight?.history || []).filter(e => e.date <= WEIGHT_GOAL_BY);
  const best = hist.reduce((b, e) => (b === null || e.kg < b.kg ? e : b), null);
  const latest = [...(state.weight?.history || [])].sort((a, b) => (a.date < b.date ? -1 : 1)).pop() || null;
  return {
    best, latest,
    won: !!best && best.kg <= WEIGHT_GOAL_KG,
    over: today > WEIGHT_GOAL_BY,
    toGo: latest ? Math.max(0, latest.kg - WEIGHT_GOAL_KG) : null,
  };
}

// ─── Reach 95kg by New Year ───────────────────────────────────────────────
// No penalty for missing it. Any weigh-in at or under the target on or before
// the deadline wins it — the goal is touching 95, not sitting there on the day.
const WEIGHT_GOAL_KG = 95;
const WEIGHT_GOAL_BY = '2027-01-01';
const WEIGHT_GOAL_REWARD = { common: 20, rare: 10, epic: 5 };
const WEIGHT_GOAL_BUDDY_STEPS = 30000;
const WEIGHT_GOAL_FREE_EVOS = 1;

// ─── January: five 5K runs, outside ───────────────────────────────────────
// Logged by hand: the app counts steps, it cannot tell a 5K outdoors from a
// day of pacing around the house.
const RUN_START = '2026-12-25';
const RUN_END = '2027-01-31';
const RUN_WINDOW_LABEL = 'by 31 Jan 2027';
const RUN_NEED = 5;
const RUN_FREE_EVOS = 3;
const RUN_BUDDY_STEPS = 40000;
const initRunChallenge = () => ({ log: [], claimedReward: false, penaltyApplied: false });

const DEC_MONTH = '2026-12';
const DEC_MONTH_LABEL = 'December 2026';
const DEC_TIERS = [
  { goal: 8000,  need: 12, label: '8K' },
  { goal: 10000, need: 6,  label: '10K' },
  { goal: 13000, need: 3,  label: '13K' },
  { goal: 15000, need: 1,  label: '15K' },
];
// Unown, Larvesta, Spiritomb, Mr. Mime, Munchlax, Rotom, Riolu, Togepi, Gible, Porygon.
// Rotom stands in for Phione, which is Mythical and already the 100k vault milestone.
const DEC_REWARD_DEX = [201, 636, 442, 122, 446, 479, 447, 175, 443, 137];
const DEC_PENALTY_EPICS = 3;
const DEC_BUDDY_FREEZE_DAYS = 7;

const NOV_MONTH = '2026-11';
const NOV_MONTH_LABEL = 'November 2026';
const NOV_DAYS_IN_MONTH = 30;
const NOV_DAYS_REQUIRED = 20;
const NOV_STEP_GOAL = 10000;

// ─── Accountability: Rameez Sir 100 Day Fitness ───────────────────────────
// A tracking programme rather than a game challenge — it has no reward, no
// penalty, and is never hidden once complete, because the record is the point.
const RAMEEZ_START = '2026-10-30';
// Written into any cell with nothing behind it, so a gap reads as a gap rather
// than as a value someone forgot to notice was missing.
const RAMEEZ_BLANK = 'DID NOT INPUT';
const RAMEEZ_SHEET_URL = 'https://docs.google.com/spreadsheets/d/1jkKxABD4GAHdXteuOLg6Ba1DI9c0aptDMf_o5Ah8dL8/edit?usp=sharing';
// Apps Script web app bound to that sheet. Posted as text/plain so the browser
// treats it as a simple request — Apps Script sends no CORS headers, and a
// preflight would be rejected outright.
const RAMEEZ_SYNC_URL = 'https://script.google.com/macros/s/AKfycbziSDBiihaREXPpL0KUyVsJ8UJAsUwVw9zAiY5Bdgd-46k91vDpuiPo1xwHX8Gwqnjamw/exec';
const RAMEEZ_DAYS = 100;

// Every parameter is entered by hand, in the order Rameez listed them.
// `record` doubles as the placeholder, matching his "What to record" column.
const RAMEEZ_FIELDS = [
  { key: 'water',        label: 'Water intake',     record: 'litres',                 type: 'number', step: '0.1', auto: true },
  { key: 'sleepHours',   label: 'Sleep duration',   record: 'Hours',                  type: 'number', step: '0.5' },
  { key: 'sleepQuality', label: 'Sleep quality',    record: 'Poor / Average / Good',  type: 'choice', choices: ['Poor', 'Average', 'Good'] },
  { key: 'steps',        label: 'Physical activity', record: 'Steps per day',         type: 'number', auto: true },
  { key: 'exerciseMins', label: 'Exercise',         record: 'Minutes',                type: 'number' },
  { key: 'meals',        label: 'Meal frequency',   record: 'Number of meals',        type: 'number' },
  { key: 'breakfastAt',  label: 'Breakfast time',   record: '--:--',                  type: 'time' },
  { key: 'lunchAt',      label: 'Lunch time',       record: '--:--',                  type: 'time' },
  { key: 'dinnerAt',     label: 'Dinner time',      record: '--:--',                  type: 'time' },
  { key: 'snackAt',      label: 'Snack time',       record: 'if any',                 type: 'time' },
  { key: 'mealCalories', label: 'Meal calories',    record: 'kcal',                   type: 'number', auto: true },
  { key: 'fruitVeg',     label: 'Fruit & vegetable', record: 'Servings',              type: 'number' },
  { key: 'protein',      label: 'Protein intake',   record: 'gms',                    type: 'number' },
  { key: 'bowel',        label: 'Bowel movement',   record: 'Regularity and any concerns', type: 'text' },
  { key: 'energy',       label: 'Energy levels',    record: 'Scale of 1–10',          type: 'number', min: 1, max: 10 },
  { key: 'hunger',       label: 'Hunger levels',    record: 'Scale of 1–10',          type: 'number', min: 1, max: 10 },
  { key: 'stress',       label: 'Stress levels',    record: 'Scale of 1–10',          type: 'number', min: 1, max: 10 },
  { key: 'weight',       label: 'Weight',           record: 'kg',                     type: 'number', step: '0.1', auto: true },
  { key: 'dailyRoutine', label: 'Daily routine',    record: 'workout, work...',       type: 'text' },
  // one-tap fill for the mix Rameez recommended, so it isn't retyped every day
  { key: 'herbalDrink',  label: 'Herbal drink',     record: 'As recommended',         type: 'text',
    preset: { label: 'Regular drink', value: '3 scoop formula, 2 scoop shakemate, 1 scoop protein' } },
  { key: 'afresh',       label: 'Afresh',           record: '1 / 2 / custom',         type: 'choice', choices: ['1', '2'], custom: true },
  { key: 'notes',        label: 'Notes',            record: 'Anything worth flagging', type: 'text' },
];

// Completing the 100 days unlocks every Eevee evolution.
// Verified against PokeAPI evolution-chain 67 — there are exactly eight.
const EEVEELUTION_DEX_IDS = [134, 135, 136, 196, 197, 470, 471, 700];

function initRameez() {
  // discontinued hides the card; the log and the reward state stay untouched,
  // so resuming puts back exactly what was there
  return { log: {}, rewardClaimed: false, discontinued: false };
}

const rameezEndDate = () => addDays(RAMEEZ_START, RAMEEZ_DAYS - 1);

// Values the app can answer for itself. Steps and weight are read live from
// history so they stay correct if a day is corrected later; water has no
// history at all — only today's running total — so it has to be captured
// into the day's entry when it is saved.
function rameezAutoValue(state, key, date) {
  if (key === 'steps') {
    const h = (state.stepHistory || []).find(e => e.date === date);
    if (h) return h.steps;
    return state.todayDate === date ? (state.todaySteps || 0) : '';
  }
  if (key === 'weight') {
    return (state.weight?.history || []).find(e => e.date === date)?.kg ?? '';
  }
  if (key === 'mealCalories') {
    const h = (state.calories?.history || []).find(e => e.date === date);
    if (h) return h.consumed ?? '';
    // the tracker keeps today's running total outside history until the day is logged
    return state.calories?.todayDate === date ? (state.calories.consumed || 0) : '';
  }
  if (key === 'water') {
    // today's running total wins while the day is current
    if (state.water?.todayDate === date) {
      return Number(((state.water.todayMl || 0) / 1000).toFixed(2));
    }
    const h = (state.water?.history || []).find(e => e.date === date);
    if (h) return Number((h.ml / 1000).toFixed(2));
    // today with nothing logged yet is genuinely zero, not unknown
    return state.todayDate === date ? 0 : '';
  }
  return '';
}


// ─── Quota challenges: a daily allowance, penalties for exceeding it ─────
// Same shape for each: an allowance that costs nothing, violations that cost
// more the closer together they fall, a repeating reward for clean streaks and
// one end-of-run tier on total clean days. A clean day is zero, not "within
// quota" — the allowance keeps you out of trouble, it does not earn progress.
const QUOTA_CHALLENGES = {
  sweets: {
    icon: '🍫',
    title: '50 Day No Sweets',
    start: '2026-10-27',
    days: 50,
    quota: 1,
    step: '1',
    unit: '',
    inputLabel: 'Sweets today',
    quotaLabel: '1 a day is free',
    note: "Sweets = sugar as the main ingredient — Indian sweets, chocolate, cake, pastry. Rice, bread and milk don't count.",
    rewardKind: 'pokemon',
  },
  rice: {
    icon: '🍙',
    title: '50 Day No White Rice',
    start: '2026-11-18',
    days: 50,
    quota: 0,                 // none allowed, so every clean day is also a quota day
    step: '0.25',
    unit: 'cups',
    inputLabel: 'Rice today',
    quotaLabel: 'none allowed',
    note: "White rice only — brown rice, millets and other grains don't count.",
    // paid in packs, not raw commons. Packs are wiped at midnight, so the
    // counts stay small enough to actually open on the day they land.
    rewardKind: 'packs',
    streakGrant: { rare: 1, common: 1 },
    finalTiers: [
      { days: 30, grant: { epic: 3, rare: 4, common: 5 }, label: '3 epic + 4 rare + 5 common packs' },
      { days: 20, grant: { epic: 2, common: 3 },          label: '2 epic + 3 common packs' },
      { days: 10, grant: { common: 2 },                   label: '2 common packs' },
    ],
  },
};

const QUOTA_STREAK_BLOCK = 5;    // clean days per repeating reward
const QUOTA_STREAK_REWARD = 5;   // default: common Pokémon per block


// Ordered harshest first; a slip with nothing near it falls through to the base.
const QUOTA_PENALTIES = [
  { windowDays: 2, lose: 7, label: 'over quota two days running' },
  { windowDays: 3, lose: 4, label: 'another over-quota day within 3 days' },
  { windowDays: 5, lose: 2, label: 'another over-quota day within 5 days' },
];
const QUOTA_PENALTY_BASE = { lose: 1, label: 'over quota, nothing near it' };

const QUOTA_FINAL_TIERS = [
  { days: 30, grant: { common: 20, epic: 10, rare: 5 }, label: '20 common + 10 epic + 5 rare' },
  { days: 20, grant: { common: 10, epic: 5 },           label: '10 common + 5 epic' },
  { days: 10, grant: { common: 5 },                     label: '5 common' },
];
// What a challenge pays per 5-day block, and what it pays at the end.
const quotaStreakGrant = key =>
  QUOTA_CHALLENGES[key].streakGrant || { common: QUOTA_STREAK_REWARD };
const quotaFinalTiers = key =>
  QUOTA_CHALLENGES[key].finalTiers || QUOTA_FINAL_TIERS;
// "2 common packs" / "1 rare + 1 common pack" from { common: 2 } etc.
// The noun goes singular when every count is one, so it reads distributively
// rather than as "1 common packs".
const grantLabel = (g, noun) => {
  const parts = Object.entries(g).map(([t, n]) => `${n} ${t}`);
  if (!noun) return parts.join(' + ');
  const singular = Object.values(g).every(n => n === 1);
  return `${parts.join(' + ')} ${singular ? noun.replace(/s$/, '') : noun}`;
};

function initQuotaChallenge() {
  return {
    log: {},                  // date -> amount consumed that day
    lastRewardedStreak: 0,    // streak length already paid, so blocks repeat but don't double-pay
    penalisedDates: [],       // dates already charged, so a re-log cannot charge twice
    finalClaimed: false,
  };
}

const quotaEndDate = key => addDays(QUOTA_CHALLENGES[key].start, QUOTA_CHALLENGES[key].days - 1);

// A day or quota challenge left untouched for longer than this is treated as
// abandoned rather than paused. Measured from the last input, or from the
// day the challenge first appeared if nothing has ever been logged.
const IDLE_FAIL_DAYS = 7;
const IDLE_FAIL_PENALTY = 5;   // commons released when a challenge is abandoned

// Releases up to n random commons. Anything locked up as debt-trap collateral,
// out on loan, or currently the buddy is left alone.
function releaseCommons(state, n) {
  const pool = (state.pokemon || []).filter(p =>
    p.packTier === 'common' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan && p.uid !== state.buddy);
  const taken = [...pool].sort(() => Math.random() - 0.5).slice(0, n);
  const gone = new Set(taken.map(p => p.uid));
  return { pokemon: (state.pokemon || []).filter(p => !gone.has(p.uid)), released: taken };
}

function quotaStats(c) {
  const log = c?.log || {};
  const dates = Object.keys(log).sort();
  const cleanDays = dates.filter(d => (log[d] || 0) === 0).length;
  let streak = 0;
  if (dates.length) {
    let d = dates[dates.length - 1];
    while (log[d] === 0) { streak++; d = addDays(d, -1); }
  }
  return { cleanDays, streak, logged: dates.length };
}

function quotaPenaltyFor(key, log, date) {
  const quota = QUOTA_CHALLENGES[key].quota;
  if ((log[date] || 0) <= quota) return null;     // within the allowance, free

  const violationsIn = (n) => {
    let count = 0;
    for (let i = 0; i < n; i++) {
      if ((log[addDays(date, -i)] || 0) > quota) count++;
    }
    return count;
  };
  for (const p of QUOTA_PENALTIES) {
    if (violationsIn(p.windowDays) >= 2) return p;
  }
  return QUOTA_PENALTY_BASE;
}

const WEIGHT_LOG_START = '2026-08-01';   // weight log in the Log tab starts here
const WORM_START       = '2026-08-01';   // worm graph only — the steps log still shows July

// 100-day manual-log challenges. seedDays = days completed before the tracker existed.
const DAY_CHALLENGES = {
  ganji: { icon: '🍚', title: '100 Day Ganji',   subtitle: 'one meal a day', target: 100, seedDays: 5 },
  acv:   { icon: '🍶', title: '100 Day ACV PQR +', subtitle: 'every day',      target: 100, seedDays: 6 },
  twoMeals: { icon: '🍛', title: '100 Day 2 Meals', subtitle: 'two meals a day', target: 100, seedDays: 0 },
  eatWindow: {
    icon: '⏳', title: '100 Day Eating Window', subtitle: 'fast 8–1 · light dinner by 8',
    target: 100, seedDays: 0,
    start: '2027-01-01',
    rules: ['Strictly no food between 8:00 AM and 1:00 PM', 'Extremely light dinner, finished before 8:00 PM'],
  },
};
const initDayChallenge = key => ({
  daysDone: DAY_CHALLENGES[key].seedDays, lastLogDate: null, log: [], claimedReward: false,
  // one that has not begun yet dates its silence from the start, not from today
  startedOn: DAY_CHALLENGES[key].start || null,
});

function initWeddingChallenge() {
  return {
    startDate: null,
    startWeight: null,
    claimedReward: false,
    penaltyApplied: false,
  };
}

const TIMING_MILESTONES = [
  { days: 5,  tier: 'common' },
  { days: 15, tier: 'rare' },
  { days: 25, tier: 'epic' },
  { days: 35, tier: 'epic' },
];

// ─── Water Intake ─────────────────────────────────────────────────────────────
const WATER_GOAL_ML = 3500; // 3.5L/day — recommended for obese adult male
const CAL_TARGET = 1500;    // net kcal/day the calorie tracker scores against

const WATER_MILESTONES = [
  { days: 5,   reward: { buddySteps: 500 } },
  { days: 10,  reward: { buddySteps: 5000 } },
  { days: 20,  reward: { buddySteps: 10000 } },
  { days: 30,  reward: { buddySteps: 5000,  packs: { common: 3 } } },
  { days: 40,  reward: { buddySteps: 10000, packs: { common: 3 }, eggs: 3 } },
  { days: 50,  reward: { buddySteps: 20000, packs: { common: 5 }, freeEvolutions: 5 } },
  { days: 60,  reward: { buddySteps: 20000, packs: { common: 10, rare: 5 } } },
  { days: 70,  reward: { buddySteps: 20000, packs: { common: 10, rare: 5,  epic: 5 } } },
  { days: 80,  reward: { buddySteps: 20000, packs: { common: 10, rare: 10, epic: 10 } } },
  { days: 90,  reward: { buddySteps: 30000, packs: { common: 10, epic: 5 } } },
  { days: 100, reward: { buddySteps: 50000, packs: { common: 10, epic: 5 } } },
];

// Free evolutions are a credit, not a Pokémon: they sit in the vault and are
// spent on a specific Pokémon from the PC. Every reward that grants them says
// so the same way, through these.
const freeEvoLabel = n => `${n} free evolution${n === 1 ? '' : 's'}`;
const FREE_EVO_WHERE = 'Free evolutions are spent on a Pokémon in the PC.';

function waterRewardLabel(r) {
  const parts = [];
  if (r.buddySteps) parts.push(`Buddy +${r.buddySteps.toLocaleString()} steps`);
  if (r.packs) Object.entries(r.packs).forEach(([t, c]) => parts.push(`${c}× ${t}`));
  if (r.freeEvolutions) parts.push(`${freeEvoLabel(r.freeEvolutions)} (PC)`);
  if (r.eggs) parts.push(`${r.eggs}× starter eggs`);
  return parts.join(' · ');
}

const DISTANCE_TIERS = [
  { km: 1,  buddySteps: 100,   packs: {} },
  { km: 3,  buddySteps: 500,   packs: {} },
  { km: 5,  buddySteps: 1000,  packs: {} },
  { km: 8,  buddySteps: 5000,  packs: {} },
  { km: 10, buddySteps: 10000, packs: { common: 1 } },
];

const MONTHLY_STEP_TIERS = [
  { pct: 50, label: 'Godmode', buddySteps: 100000, packs: { rare: 10, epic: 10 } },
  { pct: 40, label: 'Insane',  buddySteps: 70000,  packs: { rare: 15, epic: 15              } },
  { pct: 35, label: 'Crazy',   buddySteps: 60000,  packs: { rare: 5,  epic: 5               } },
  { pct: 30, label: 'Beast',   buddySteps: 50000,  packs: { rare: 3,  epic: 3               } },
  { pct: 25, label: 'Elite',   buddySteps: 40000,  packs: { rare: 3,  epic: 1               } },
  { pct: 20, label: 'Great',   buddySteps: 30000,  packs: { rare: 2,  common: 2             } },
  { pct: 15, label: 'Strong',  buddySteps: 20000,  packs: { rare: 1,  common: 2             } },
  { pct: 10, label: 'Good',    buddySteps: 15000,  packs: { common: 3                       } },
  { pct: 5,  label: 'Solid',   buddySteps: 10000,  packs: { common: 2                       } },
  { pct: 0,  label: 'Hit it',  buddySteps: 5000,   packs: { common: 1                       } },
];

// Steps so far this month, counting today, which is not archived until the
// next load.
function monthlyActual(state, month) {
  const hist = (state.stepHistory || []).filter(e => e.date.startsWith(month)).reduce((sum, e) => sum + e.steps, 0);
  return hist + (month === todayString().slice(0, 7) ? (state.todaySteps || 0) : 0);
}
const monthlyPctOver = (actual, target) =>
  target > 0 && actual >= target ? Math.round(((actual - target) / target) * 100) : null;

// What reaching a rung pays. The steps decide which rung you stand on; a
// 2-month streak pays you the rung above it.
const monthlyPayFor = (idx, streak) =>
  MONTHLY_STEP_TIERS[(streak || 0) >= 2 && idx > 0 ? idx - 1 : idx];

// Every rung the month has passed, newest first, as { pct, payTier }.
function monthlyRungsReached(pctOver, streak) {
  if (pctOver === null) return [];
  return MONTHLY_STEP_TIERS
    .map((t, idx) => ({ pct: t.pct, payTier: monthlyPayFor(idx, streak) }))
    .filter(r => pctOver >= r.pct);
}

// Anything passed and not yet collected.
function monthlyClaimable(state) {
  const mc = state?.monthlyChallenge;
  if (!mc) return false;
  if ((mc.pendingClaim?.pcts || []).length > 0) return true;
  const pctOver = monthlyPctOver(monthlyActual(state, mc.month), mc.target);
  const taken = mc.claimedTiers || [];
  return monthlyRungsReached(pctOver, mc.streak || 0).some(r => !taken.includes(r.pct));
}

const TREADMILL_TIERS = [
  { mins: 5,  buddySteps: 500,  packs: {} },
  { mins: 10, buddySteps: 2000, packs: {} },
  { mins: 20, buddySteps: 0,    packs: { common: 1 } },
  { mins: 30, buddySteps: 1000, packs: { common: 1 } },
  { mins: 45, buddySteps: 3000, packs: { common: 1 } },
  { mins: 50, buddySteps: 0,    packs: { rare: 1, common: 1 } },
  { mins: 60, buddySteps: 3000, packs: { rare: 1, common: 1 } },
];

function initTiming() {
  return { streak: 0, lastLogDate: null, claimedMilestones: [], pendingReward: null };
}

function loanThreshold(index, prevDefaulted) {
  return LOAN_BASE * (index + 1) + (prevDefaulted ? LOAN_PENALTY : 0);
}

function initLoan() {
  return {
    index: 0,
    status: 'locked',      // locked | active | complete | defaulted
    pokemon: null,
    pokemonUid: null,
    startDate: null,
    daysCompleted: 0,
    graceUsed: false,
    lastPaidDate: null,
    prevDefaulted: false,
  };
}

const STARTER_MILESTONES = [
  { starter: 'Chikorita',  type: 'Grass',        region: 'Johto',  threshold: 1000,  reward: 'starter' },
  { starter: 'Snivy',      type: 'Grass',        region: 'Unova',  threshold: 2900,  reward: 'starter' },
  { starter: 'Oshawott',   type: 'Water',        region: 'Unova',  threshold: 4800,  reward: 'starter' },
  { starter: 'Popplio',    type: 'Water',        region: 'Alola',  threshold: 6700,  reward: 'starter' },
  { starter: 'Chespin',    type: 'Grass',        region: 'Kalos',  threshold: 8500,  reward: 'starter' },
  { starter: 'Quaxly',     type: 'Water',        region: 'Paldea', threshold: 10400, reward: 'starter' },
  { starter: 'Sobble',     type: 'Water',        region: 'Galar',  threshold: 12300, reward: 'starter' },
  { starter: 'Tepig',      type: 'Fire',         region: 'Unova',  threshold: 14200, reward: 'starter' },
  { starter: 'Rowlet',     type: 'Grass/Flying', region: 'Alola',  threshold: 16100, reward: 'starter' },
  { starter: 'Treecko',    type: 'Grass',        region: 'Hoenn',  threshold: 18000, reward: 'starter' },
  { starter: 'Cyndaquil',  type: 'Fire',         region: 'Johto',  threshold: 19800, reward: 'starter' },
  { starter: 'Fennekin',   type: 'Fire',         region: 'Kalos',  threshold: 21700, reward: 'starter' },
  { starter: 'Grookey',    type: 'Grass',        region: 'Galar',  threshold: 23600, reward: 'starter' },
  { starter: 'Sprigatito', type: 'Grass',        region: 'Paldea', threshold: 25500, reward: 'starter' },
  { starter: 'Totodile',   type: 'Water',        region: 'Johto',  threshold: 27400, reward: 'starter' },
  { starter: 'Litten',     type: 'Fire',         region: 'Alola',  threshold: 29300, reward: 'starter' },
  { starter: 'Turtwig',    type: 'Grass',        region: 'Sinnoh', threshold: 31200, reward: 'starter' },
  { starter: 'Squirtle',   type: 'Water',        region: 'Kanto',  threshold: 33000, reward: 'starter' },
  { starter: 'Froakie',    type: 'Water',        region: 'Kalos',  threshold: 34900, reward: 'starter' },
  { starter: 'Scorbunny',  type: 'Fire',         region: 'Galar',  threshold: 36800, reward: 'starter' },
  { starter: 'Bulbasaur',  type: 'Grass/Poison', region: 'Kanto',  threshold: 38700, reward: 'starter' },
  { starter: 'Piplup',     type: 'Water',        region: 'Sinnoh', threshold: 40600, reward: 'starter' },
  { starter: 'Torchic',    type: 'Fire',         region: 'Hoenn',  threshold: 42500, reward: 'starter' },
  { starter: 'Charmander', type: 'Fire',         region: 'Kanto',  threshold: 44300, reward: 'starter' },
  { starter: 'Mudkip',     type: 'Water',        region: 'Hoenn',  threshold: 46200, reward: 'starter' },
  { starter: 'Fuecoco',    type: 'Fire',         region: 'Paldea', threshold: 48100, reward: 'starter' },
  { starter: 'Chimchar',   type: 'Fire',         region: 'Sinnoh', threshold: 50000, reward: 'starter' },
];

const TRAINER_MILESTONES = [
  // Kanto
  { trainer: 'Lorelei',       region: 'Kanto',  role: 'elite4',   threshold: 500000, reward: 'elite', team: ['Dewgong','Cloyster','Slowbro','Jynx','Lapras'] },
  { trainer: 'Bruno (Kanto)', region: 'Kanto',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Onix','Hitmonchan','Hitmonlee','Onix','Machamp'] },
  { trainer: 'Agatha',        region: 'Kanto',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Gengar','Golbat','Haunter','Arbok','Gengar'] },
  { trainer: 'Lance (E4)',    region: 'Kanto',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Gyarados','Dragonair','Dragonite','Aerodactyl','Dragonite'] },
  { trainer: 'Blue',          region: 'Kanto',  role: 'champion', threshold: 650000, reward: 'elite', team: ['Pidgeot','Alakazam','Rhydon','Gyarados','Exeggutor','Charizard'] },
  // Johto
  { trainer: 'Will',          region: 'Johto',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Xatu','Jynx','Exeggutor','Slowbro','Xatu'] },
  { trainer: 'Koga',          region: 'Johto',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Ariados','Venomoth','Forretress','Crobat'] },
  { trainer: 'Bruno (Johto)', region: 'Johto',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Hitmontop','Hitmonlee','Hitmonchan','Onix','Machamp'] },
  { trainer: 'Karen',         region: 'Johto',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Umbreon','Vileplume','Gengar','Murkrow','Houndoom'] },
  { trainer: 'Lance',         region: 'Johto',  role: 'champion', threshold: 650000, reward: 'elite', team: ['Gyarados','Dragonite','Dragonite','Aerodactyl','Charizard','Dragonite'] },
  // Hoenn
  { trainer: 'Sidney',        region: 'Hoenn',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Mightyena','Shiftry','Cacturne','Crawdaunt','Absol'] },
  { trainer: 'Phoebe',        region: 'Hoenn',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Dusclops','Banette','Sableye','Banette','Dusclops'] },
  { trainer: 'Glacia',        region: 'Hoenn',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Glalie','Sealeo','Sealeo','Glalie','Walrein'] },
  { trainer: 'Drake',         region: 'Hoenn',  role: 'elite4',   threshold: 650000, reward: 'elite', team: ['Shelgon','Altaria','Flygon','Flygon','Salamence'] },
  { trainer: 'Steven',        region: 'Hoenn',  role: 'champion', threshold: 700000, reward: 'elite', team: ['Skarmory','Armaldo','Aggron','Claydol','Cradily','Metagross'] },
  // Sinnoh
  { trainer: 'Aaron',         region: 'Sinnoh', role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Dustox','Drapion','Beautifly','Vespiquen','Heracross'] },
  { trainer: 'Bertha',        region: 'Sinnoh', role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Whiscash','Gliscor','Golem','Rhyperior','Hippowdon'] },
  { trainer: 'Flint',         region: 'Sinnoh', role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Houndoom','Rapidash','Flareon','Infernape','Magmortar'] },
  { trainer: 'Lucian',        region: 'Sinnoh', role: 'elite4',   threshold: 650000, reward: 'elite', team: ['Mr. Mime','Girafarig','Medicham','Alakazam','Bronzong'] },
  { trainer: 'Cynthia',       region: 'Sinnoh', role: 'champion', threshold: 750000, reward: 'elite', team: ['Spiritomb','Roserade','Togekiss','Lucario','Milotic','Garchomp'] },
  // Unova
  { trainer: 'Shauntal',      region: 'Unova',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Cofagrigus','Jellicent','Golurk','Chandelure'] },
  { trainer: 'Grimsley',      region: 'Unova',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Liepard','Scrafty','Krookodile','Bisharp'] },
  { trainer: 'Caitlin',       region: 'Unova',  role: 'elite4',   threshold: 650000, reward: 'elite', team: ['Musharna','Sigilyph','Reuniclus','Gothitelle'] },
  { trainer: 'Marshal',       region: 'Unova',  role: 'elite4',   threshold: 650000, reward: 'elite', team: ['Throh','Sawk','Mienshao','Conkeldurr'] },
  { trainer: 'Alder',         region: 'Unova',  role: 'champion', threshold: 700000, reward: 'elite', team: ['Accelgor','Escavalier','Bouffalant','Druddigon','Volcarona'] },
  { trainer: 'Iris',          region: 'Unova',  role: 'champion', threshold: 750000, reward: 'elite', team: ['Hydreigon','Druddigon','Aggron','Lapras','Archeops','Haxorus'] },
  // Kalos
  { trainer: 'Malva',         region: 'Kalos',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Pyroar','Torkoal','Chandelure','Talonflame'] },
  { trainer: 'Wikstrom',      region: 'Kalos',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Klefki','Probopass','Scizor','Aegislash'] },
  { trainer: 'Drasna',        region: 'Kalos',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Dragalge','Druddigon','Altaria','Noivern'] },
  { trainer: 'Siebold',       region: 'Kalos',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Clawitzer','Gyarados','Starmie','Barbaracle'] },
  { trainer: 'Diantha',       region: 'Kalos',  role: 'champion', threshold: 650000, reward: 'elite', team: ['Hawlucha','Tyrantrum','Aurorus','Gourgeist','Goodra','Gardevoir'] },
  // Alola
  { trainer: 'Hala',          region: 'Alola',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Hariyama','Primeape','Bewear','Poliwrath'] },
  { trainer: 'Olivia',        region: 'Alola',  role: 'elite4',   threshold: 550000, reward: 'elite', team: ['Relicanth','Carbink','Lycanroc'] },
  { trainer: 'Acerola',       region: 'Alola',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Sableye','Drifblim','Dhelmise','Froslass'] },
  { trainer: 'Kahili',        region: 'Alola',  role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Skarmory','Crobat','Oricorio','Mandibuzz'] },
  { trainer: 'Kukui',         region: 'Alola',  role: 'champion', threshold: 700000, reward: 'elite', team: ['Lycanroc','Ninetales','Braviary','Magnezone','Snorlax','Incineroar'] },
  // Galar
  { trainer: 'Leon',          region: 'Galar',  role: 'champion', threshold: 750000, reward: 'elite', team: ['Aegislash','Dragapult','Haxorus','Seismitoad','Rillaboom','Charizard'] },
  // Paldea
  { trainer: 'Rika',          region: 'Paldea', role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Whiscash','Camerupt','Donphan','Dugtrio','Clodsire'] },
  { trainer: 'Poppy',         region: 'Paldea', role: 'elite4',   threshold: 600000, reward: 'elite', team: ['Copperajah','Corviknight','Bronzong','Tinkaton'] },
  { trainer: 'Larry',         region: 'Paldea', role: 'elite4',   threshold: 650000, reward: 'elite', team: ['Tropius','Staraptor','Altaria','Oricorio','Flamigo'] },
  { trainer: 'Hassel',        region: 'Paldea', role: 'elite4',   threshold: 700000, reward: 'elite', team: ['Noivern','Dragalge','Haxorus','Flapple','Baxcalibur'] },
  { trainer: 'Geeta',         region: 'Paldea', role: 'champion', threshold: 700000, reward: 'elite', team: ['Espathra','Gogoat','Veluza','Avalugg','Kingambit','Glimmora'] },
];

const GYM_LEADER_MILESTONES = [
  { trainer: 'Brock',        region: 'Kanto',  team: ['Geodude','Onix'],                                              threshold: 55000,  reward: 'gym' },
  { trainer: 'Falkner',      region: 'Johto',  team: ['Pidgey','Pidgeotto'],                                          threshold: 61500,  reward: 'gym' },
  { trainer: 'Cilan',        region: 'Unova',  team: ['Lillipup','Pansage'],                                          threshold: 68500,  reward: 'gym' },
  { trainer: 'Milo',         region: 'Galar',  team: ['Gossifleur','Eldegoss'],                                       threshold: 75000,  reward: 'gym' },
  { trainer: 'Roxanne',      region: 'Hoenn',  team: ['Geodude','Nosepass'],                                          threshold: 81500,  reward: 'gym' },
  { trainer: 'Bugsy',        region: 'Johto',  team: ['Scyther','Metapod','Kakuna'],                                  threshold: 88500,  reward: 'gym' },
  { trainer: 'Viola',        region: 'Kalos',  team: ['Surskit','Vivillon'],                                          threshold: 95000,  reward: 'gym' },
  { trainer: 'Hala',         region: 'Alola',  team: ['Machop','Makuhita','Crabrawler'],                              threshold: 101500, reward: 'gym' },
  { trainer: 'Misty',        region: 'Kanto',  team: ['Staryu','Starmie'],                                            threshold: 108500, reward: 'gym' },
  { trainer: 'Lenora',       region: 'Unova',  team: ['Herdier','Watchog'],                                           threshold: 115000, reward: 'gym' },
  { trainer: 'Roark',        region: 'Sinnoh', team: ['Geodude','Onix','Cranidos'],                                   threshold: 121500, reward: 'gym' },
  { trainer: 'Katy',         region: 'Paldea', team: ['Nymble','Tarountula','Teddiursa'],                             threshold: 128500, reward: 'gym' },
  { trainer: 'Brassius',     region: 'Paldea', team: ['Petilil','Smoliv','Sudowoodo'],                                threshold: 135000, reward: 'gym' },
  { trainer: 'Brawly',       region: 'Hoenn',  team: ['Machop','Makuhita'],                                           threshold: 141500, reward: 'gym' },
  { trainer: 'Lt. Surge',    region: 'Kanto',  team: ['Voltorb','Pikachu','Raichu'],                                  threshold: 148500, reward: 'gym' },
  { trainer: 'Gardenia',     region: 'Sinnoh', team: ['Cherubi','Turtwig','Roserade'],                                threshold: 155000, reward: 'gym' },
  { trainer: 'Flannery',     region: 'Hoenn',  team: ['Slugma','Torkoal'],                                            threshold: 161500, reward: 'gym' },
  { trainer: 'Koga',         region: 'Kanto',  team: ['Koffing','Muk','Koffing','Weezing'],                           threshold: 168500, reward: 'gym' },
  { trainer: 'Nessa',        region: 'Galar',  team: ['Goldeen','Arrokuda','Drednaw'],                                threshold: 175000, reward: 'gym' },
  { trainer: 'Wattson',      region: 'Hoenn',  team: ['Magnemite','Voltorb','Magneton'],                              threshold: 181500, reward: 'gym' },
  { trainer: 'Ramos',        region: 'Kalos',  team: ['Jumpluff','Weepinbell','Gogoat'],                              threshold: 188500, reward: 'gym' },
  { trainer: 'Blaine',       region: 'Kanto',  team: ['Growlithe','Ponyta','Rapidash','Arcanine'],                    threshold: 195000, reward: 'gym' },
  { trainer: 'Erika',        region: 'Kanto',  team: ['Victreebel','Tangela','Vileplume'],                            threshold: 201500, reward: 'gym' },
  { trainer: 'Whitney',      region: 'Johto',  team: ['Clefairy','Miltank'],                                          threshold: 208500, reward: 'gym' },
  { trainer: 'Chuck',        region: 'Johto',  team: ['Primeape','Poliwrath'],                                        threshold: 215000, reward: 'gym' },
  { trainer: 'Maylene',      region: 'Sinnoh', team: ['Meditite','Machoke','Lucario'],                                threshold: 221500, reward: 'gym' },
  { trainer: 'Norman',       region: 'Hoenn',  team: ['Slaking','Vigoroth','Slaking'],                                threshold: 228500, reward: 'gym' },
  { trainer: 'Crasher Wake', region: 'Sinnoh', team: ['Gyarados','Quagsire','Floatzel'],                              threshold: 235000, reward: 'gym' },
  { trainer: 'Korrina',      region: 'Kalos',  team: ['Mienfoo','Machoke','Hawlucha'],                                threshold: 241500, reward: 'gym' },
  { trainer: 'Elesa',        region: 'Unova',  team: ['Emolga','Emolga','Zebstrika'],                                 threshold: 248500, reward: 'gym' },
  { trainer: 'Volkner',      region: 'Sinnoh', team: ['Raichu','Ambipom','Octillery','Luxray'],                       threshold: 255000, reward: 'gym' },
  { trainer: 'Wulfric',      region: 'Kalos',  team: ['Cryogonal','Abomasnow','Avalugg'],                             threshold: 261500, reward: 'gym' },
  { trainer: 'Candice',      region: 'Sinnoh', team: ['Snover','Sneasel','Medicham','Abomasnow'],                     threshold: 268500, reward: 'gym' },
  { trainer: 'Morty',        region: 'Johto',  team: ['Gastly','Haunter','Gengar','Haunter'],                         threshold: 275000, reward: 'gym' },
  { trainer: 'Jasmine',      region: 'Johto',  team: ['Magnemite','Magnemite','Steelix'],                             threshold: 281500, reward: 'gym' },
  { trainer: 'Pryce',        region: 'Johto',  team: ['Seel','Dewgong','Piloswine'],                                  threshold: 288500, reward: 'gym' },
  { trainer: 'Clair',        region: 'Johto',  team: ['Dragonair','Dragonair','Kingdra'],                             threshold: 295000, reward: 'gym' },
  { trainer: 'Winona',       region: 'Hoenn',  team: ['Swellow','Pelipper','Skarmory','Altaria'],                     threshold: 301500, reward: 'gym' },
  { trainer: 'Fantina',      region: 'Sinnoh', team: ['Drifblim','Gengar','Mismagius'],                               threshold: 308500, reward: 'gym' },
  { trainer: 'Byron',        region: 'Sinnoh', team: ['Bronzor','Steelix','Bastiodon'],                               threshold: 315000, reward: 'gym' },
  { trainer: 'Wallace',      region: 'Hoenn',  team: ['Luvdisc','Sealeo','Seaking','Whiscash','Milotic'],             threshold: 321500, reward: 'gym' },
  { trainer: 'Giovanni',     region: 'Kanto',  team: ['Dugtrio','Nidoqueen','Nidoking','Rhyhorn'],                    threshold: 328500, reward: 'gym' },
  { trainer: 'Olivia',       region: 'Alola',  team: ['Omanyte','Boldore','Lycanroc'],                                threshold: 335000, reward: 'gym' },
  { trainer: 'Nanu',         region: 'Alola',  team: ['Sableye','Krokorok','Persian'],                                threshold: 341500, reward: 'gym' },
  { trainer: 'Acerola',      region: 'Alola',  team: ['Sableye','Drifblim','Froslass'],                               threshold: 348500, reward: 'gym' },
  { trainer: 'Grant',        region: 'Kalos',  team: ['Amaura','Tyrunt'],                                             threshold: 355000, reward: 'gym' },
  { trainer: 'Clemont',      region: 'Kalos',  team: ['Emolga','Magneton','Heliolisk'],                               threshold: 361500, reward: 'gym' },
  { trainer: 'Valerie',      region: 'Kalos',  team: ['Mawile','Mr. Mime','Sylveon'],                                 threshold: 368500, reward: 'gym' },
  { trainer: 'Olympia',      region: 'Kalos',  team: ['Sigilyph','Slowking','Meowstic'],                              threshold: 375000, reward: 'gym' },
  { trainer: 'Skyla',        region: 'Unova',  team: ['Swoobat','Unfezant','Swanna'],                                 threshold: 381500, reward: 'gym' },
  { trainer: 'Brycen',       region: 'Unova',  team: ['Cryogonal','Beartic','Vanilluxe'],                             threshold: 388500, reward: 'gym' },
  { trainer: 'Drayden',      region: 'Unova',  team: ['Druddigon','Flygon','Haxorus'],                                threshold: 395000, reward: 'gym' },
  { trainer: 'Burgh',        region: 'Unova',  team: ['Whirlipede','Dwebble','Leavanny'],                             threshold: 401500, reward: 'gym' },
  { trainer: 'Clay',         region: 'Unova',  team: ['Krokorok','Palpitoad','Excadrill'],                            threshold: 408500, reward: 'gym' },
  { trainer: 'Bea',          region: 'Galar',  team: ['Hitmontop','Pangoro',"Sirfetch'd",'Machamp'],                  threshold: 415000, reward: 'gym' },
  { trainer: 'Allister',     region: 'Galar',  team: ['Yamask','Mimikyu','Cursola','Gengar'],                         threshold: 421500, reward: 'gym' },
  { trainer: 'Opal',         region: 'Galar',  team: ['Weezing','Mawile','Togekiss','Alcremie'],                      threshold: 428500, reward: 'gym' },
  { trainer: 'Piers',        region: 'Galar',  team: ['Scrafty','Malamar','Skuntank','Obstagoon'],                    threshold: 435000, reward: 'gym' },
  { trainer: 'Gordie',       region: 'Galar',  team: ['Barbaracle','Shuckle','Stonjourner','Coalossal'],              threshold: 441500, reward: 'gym' },
  { trainer: 'Melony',       region: 'Galar',  team: ['Frosmoth','Darmanitan','Eiscue','Lapras'],                     threshold: 448500, reward: 'gym' },
  { trainer: 'Raihan',       region: 'Galar',  team: ['Gigalith','Flygon','Sandaconda','Duraludon'],                  threshold: 455000, reward: 'gym' },
  { trainer: 'Iono',         region: 'Paldea', team: ['Wattrel','Bellibolt','Luxio','Mismagius'],                     threshold: 461500, reward: 'gym' },
  { trainer: 'Kofu',         region: 'Paldea', team: ['Veluza','Wugtrio','Crabominable'],                             threshold: 468500, reward: 'gym' },
  { trainer: 'Larry',        region: 'Paldea', team: ['Komala','Dudunsparce','Staraptor'],                            threshold: 475000, reward: 'gym' },
  { trainer: 'Ryme',         region: 'Paldea', team: ['Mimikyu','Banette','Houndstone','Toxtricity'],                 threshold: 481500, reward: 'gym' },
  { trainer: 'Tulip',        region: 'Paldea', team: ['Farigiraf','Gardevoir','Espathra','Florges'],                  threshold: 488500, reward: 'gym' },
  { trainer: 'Grusha',       region: 'Paldea', team: ['Frosmoth','Beartic','Cetitan','Altaria'],                      threshold: 495000, reward: 'gym' },
];

const TYPE_COLORS = {
  fire: '#f08030', water: '#6890f0', grass: '#78c850', electric: '#f8d030',
  psychic: '#f85888', ice: '#98d8d8', dragon: '#7038f8', dark: '#705848',
  fairy: '#ee99ac', normal: '#a8a878', fighting: '#c03028', flying: '#a890f0',
  poison: '#a040a0', ground: '#e0c068', rock: '#b8a038', bug: '#a8b820',
  ghost: '#705898', steel: '#b8b8d0',
};

const ACHIEVEMENTS_META = [
  { key: 'firstPokemon',    label: 'First Catch',         desc: 'Catch your first Pokémon',         icon: '🎉' },
  { key: 'firstDuplicate',  label: 'Collector',           desc: 'Get a duplicate Pokémon',          icon: '📦' },
  { key: 'firstRare',       label: 'Rare Find',           desc: 'Open a Rare pack',                 icon: '💎' },
  { key: 'firstEpic',       label: 'Epic Pull',           desc: 'Open an Epic pack',                icon: '⚡' },
  { key: 'firstLegendary',  label: 'Legendary!',          desc: 'Open a Legendary pack',            icon: '🌟' },
  { key: 'fullTeam',        label: 'Full Team',           desc: 'Fill all 6 team slots',            icon: '🏆' },
  { key: 'steps100k',       label: '100K Steps',          desc: 'Walk 100,000 lifetime steps',      icon: '👟' },
  { key: 'steps500k',       label: '500K Steps',          desc: 'Walk 500,000 lifetime steps',      icon: '🏃' },
  { key: 'steps1m',         label: '1 Million Steps',     desc: 'Walk 1,000,000 lifetime steps',    icon: '🚀' },
];


// ─── Pokémon Pools ─────────────────────────────────────────────────────────

const ALL_IDS = Array.from({ length: 1010 }, (_, i) => i + 1);

const LEGENDARY_IDS = new Set([
  144,145,146,150,151,243,244,245,249,250,251,377,378,379,380,381,382,383,384,385,386,
  480,481,482,483,484,485,486,487,488,489,490,491,492,493,494,638,639,640,641,642,643,
  644,645,646,647,648,649,716,717,718,719,720,721,772,773,785,786,787,788,789,790,791,
  792,793,794,795,796,797,798,799,800,801,802,803,804,805,806,807,888,889,890,891,892,
  893,894,895,896,897,898,
  905,                                  // Enamorus — the fourth Force of Nature
  1001,1002,1003,1004,1005,1006,1007,1008,1009,1010
]);

const EPIC_IDS = new Set([
  3,6,9,12,15,18,20,26,31,34,36,38,40,45,47,49,51,53,55,57,59,62,65,68,71,73,76,78,80,
  82,83,85,87,89,91,94,97,99,101,103,105,106,107,110,112,113,115,117,119,121,122,123,124,
  125,126,127,128,131,134,135,136,137,139,141,142,143,149,154,157,160,162,164,166,168,169,
  171,178,182,184,186,189,192,196,197,199,202,205,208,210,212,214,219,221,224,227,229,230,
  232,234,237,241,248,254,257,260,262,264,267,269,272,275,279,282,286,289,291,295,297,302,
  305,306,310,319,321,323,326,330,334,338,340,342,344,346,348,350,354,356,359,362,365,368,
  373,376,392,395,398,407,409,411,416,419,421,424,426,430,432,435,437,442,445,448,452,454,
  457,460,461,462,463,464,465,466,467,468,469,470,471,472,473,474,475,476,477,478,500,503,
  512,514,516,518,523,526,528,530,534,537,542,545,549,553,555,558,561,563,569,571,576,579,
  584,589,591,593,596,598,601,604,609,612,614,617,620,625,628,630,635,637,658,663,666,671,
  673,675,676,681,683,687,689,691,693,695,697,700,702,706,707,709,711,713,715,724,727,730,
  733,738,740,743,748,752,756,758,760,763,765,768,771,776,778,784,812,815,818,820,823,826,
  830,834,839,841,842,847,849,851,855,858,861,863,866,869,873,876,877,879,881,884,886,908,
  911,914,917,920,923,925,928,931,934,937,940,943,947,950,953,956,959,962,964,967,970,973,
  976,978,980,982,984,986,988,990,993,996,998,1000
]);

const RARE_IDS = new Set([
  2,5,8,11,14,17,30,33,42,44,58,60,64,67,70,74,79,81,84,86,88,90,93,96,98,100,102,104,
  111,116,118,120,130,132,133,138,140,153,156,159,174,175,176,177,180,183,185,187,190,193,
  194,198,201,203,206,207,209,211,213,215,216,218,220,222,225,226,228,231,235,236,238,239,
  240,246,247,252,255,258,261,263,265,266,268,270,271,273,274,276,277,278,280,281,285,287,
  288,290,293,294,296,298,299,300,303,304,311,312,315,316,317,318,320,322,324,325,327,328,
  329,331,332,333,335,336,337,339,341,343,345,347,349,351,352,353,355,357,358,360,361,363,
  364,366,367,369,370,371,374,375,390,393,396,399,401,403,406,408,410,412,415,417,418,420,
  422,423,425,427,428,429,431,433,434,436,438,439,440,441,443,444,446,447,449,450,451,453,
  455,456,458,459,495,498,501,504,507,509,511,513,515,517,519,521,522,524,527,529,532,535,
  538,539,540,543,546,547,550,551,554,556,557,559,560,562,564,566,568,570,572,574,575,577,
  578,580,581,582,583,585,587,588,590,592,594,595,597,599,600,602,603,605,606,607,608,610,
  611,613,615,616,618,619,621,622,623,624,626,627,629,631,632,633,634,636,650,653,656,659,
  661,664,667,669,672,674,677,678,679,680,682,684,685,686,688,690,692,694,696,698,699,701,
  703,704,705,708,710,712,714,722,725,728,731,734,736,741,744,745,746,747,749,750,751,753,
  754,755,757,759,761,762,764,766,767,769,774,775,777,779,780,781,782,783,808,809,810,813,
  816,819,821,824,827,828,829,831,832,833,835,836,837,838,840,843,844,846,848,850,852,854,
  856,857,859,860,862,864,865,867,868,870,871,872,874,875,878,880,882,883,885,887,906,909,
  912,915,918,921,924,926,929,932,935,938,941,944,948,951,954,957,960,963,965,968,971,974,
  977,979,981,983,985,987,989,991,994,997,999
]);

const COMMON_IDS = ALL_IDS.filter(id => !LEGENDARY_IDS.has(id) && !EPIC_IDS.has(id) && !RARE_IDS.has(id));

// Which pool a Pokémon belongs to, by dexId — true whether or not it is owned,
// so the Pokédex can name the tier of something you have never seen.
function poolTierOf(dexId) {
  const id = Number(dexId);
  if (LEGENDARY_IDS.has(id)) return 'legendary';
  if (EPIC_IDS.has(id)) return 'epic';
  if (RARE_IDS.has(id)) return 'rare';
  return 'common';
}

// ─── Shop: boosts ─────────────────────────────────────────────────────────
// A boost is aimed at one Pokémon you do not own and sets the chance the next
// pack of that tier gives you exactly it. Spent when the pack opens, hit or
// miss. Legendaries have no boost — they do not come out of packs.
const BOOST_GRADES = [
  { key: 'boost', label: 'Boost',       pct: 25,  add: 0   },
  { key: 'super', label: 'Super Boost', pct: 50,  add: 400 },
  { key: 'ultra', label: 'Ultra Boost', pct: 75,  add: 650 },
  { key: 'max',   label: 'Max Boost',   pct: 100, add: 900 },
];
const BOOST_TIERS = [
  { tier: 'common', label: 'Common', base: 100  },
  { tier: 'rare',   label: 'Rare',   base: 1500 },
  { tier: 'epic',   label: 'Epic',   base: 3000 },
];
const SHOP_ITEMS = BOOST_TIERS.flatMap(t => BOOST_GRADES.map(g => ({
  id: `${t.tier}:${g.key}`,
  tier: t.tier,
  grade: g.key,
  name: `${t.label} ${g.label}`,
  pct: g.pct,
  steps: t.base + g.add,
})));
const shopItem = id => SHOP_ITEMS.find(i => i.id === id) || null;

// All base-form starter Pokémon across all generations
const STARTERS_POOL = [
  1,4,7,       // Gen 1: Bulbasaur, Charmander, Squirtle
  152,155,158, // Gen 2: Chikorita, Cyndaquil, Totodile
  252,255,258, // Gen 3: Treecko, Torchic, Mudkip
  387,390,393, // Gen 4: Turtwig, Chimchar, Piplup
  495,498,501, // Gen 5: Snivy, Tepig, Oshawott
  650,653,656, // Gen 6: Chespin, Fennekin, Froakie
  722,725,728, // Gen 7: Rowlet, Litten, Popplio
  810,813,816, // Gen 8: Grookey, Scorbunny, Sobble
  906,909,912, // Gen 9: Sprigatito, Fuecoco, Quaxly
];

const POOLS = {
  common: COMMON_IDS,
  rare: [...RARE_IDS],
  epic: [...EPIC_IDS],
};

// Legendary & Mythical Pokémon unlocked as direct rewards at cumulative step milestones
// Pokémon the games hand you rather than letting you catch: starters already
// covered by the Starters ladder are excluded, as are the three legendaries
// the shop already sells. Prices run 10,000-96,538, slotting in below the
// legendaries so the Exchange reads as one ascending list. Tier is set by base
// stat total, with the break at the natural 330/350 gap in the data.
// Every dexId here was resolved against PokeAPI, not transcribed.
// ─── Split Evolutions ─────────────────────────────────────────────────────
// The 19 Pokémon that can become more than one species. Owning one is the
// only way a row appears; the vault pays for picking which way it goes.
// Priced 50K–100K evenly, ordered by the best evolution each can reach.
const SPLIT_EVOLUTIONS = [
  { dexId: 265, name: "Wurmple", region: "Hoenn", steps: 50000,
    into: [
      { dexId: 266, name: "Silcoon" },
      { dexId: 268, name: "Cascoon" },
    ] },
  { dexId: 412, name: "Burmy", region: "Sinnoh", steps: 52778,
    into: [
      { dexId: 413, name: "Wormadam" },
      { dexId: 414, name: "Mothim" },
    ] },
  { dexId: 194, name: "Wooper", region: "Johto", steps: 55556,
    into: [
      { dexId: 195, name: "Quagsire" },
      { dexId: 980, name: "Clodsire" },
    ] },
  { dexId: 52, name: "Meowth", region: "Kanto", steps: 58333,
    into: [
      { dexId: 53, name: "Persian" },
      { dexId: 863, name: "Perrserker" },
    ] },
  { dexId: 236, name: "Tyrogue", region: "Johto", steps: 61111,
    into: [
      { dexId: 106, name: "Hitmonlee" },
      { dexId: 107, name: "Hitmonchan" },
      { dexId: 237, name: "Hitmontop" },
    ] },
  { dexId: 290, name: "Nincada", region: "Hoenn", steps: 63889,
    into: [
      { dexId: 292, name: "Shedinja" },
      { dexId: 291, name: "Ninjask" },
    ] },
  { dexId: 361, name: "Snorunt", region: "Hoenn", steps: 66667,
    into: [
      { dexId: 362, name: "Glalie" },
      { dexId: 478, name: "Froslass" },
    ] },
  { dexId: 562, name: "Yamask", region: "Unova", steps: 69444,
    into: [
      { dexId: 563, name: "Cofagrigus" },
      { dexId: 867, name: "Runerigus" },
    ] },
  { dexId: 366, name: "Clamperl", region: "Hoenn", steps: 72222,
    into: [
      { dexId: 367, name: "Huntail" },
      { dexId: 368, name: "Gorebyss" },
    ] },
  { dexId: 840, name: "Applin", region: "Galar", steps: 75000,
    into: [
      { dexId: 841, name: "Flapple" },
      { dexId: 842, name: "Appletun" },
      { dexId: 1011, name: "Dipplin" },
    ] },
  { dexId: 44, name: "Gloom", region: "Kanto", steps: 77778,
    into: [
      { dexId: 45, name: "Vileplume" },
      { dexId: 182, name: "Bellossom" },
    ] },
  { dexId: 79, name: "Slowpoke", region: "Kanto", steps: 80556,
    into: [
      { dexId: 80, name: "Slowbro" },
      { dexId: 199, name: "Slowking" },
    ] },
  { dexId: 123, name: "Scyther", region: "Kanto", steps: 83333,
    into: [
      { dexId: 212, name: "Scizor" },
      { dexId: 900, name: "Kleavor" },
    ] },
  { dexId: 61, name: "Poliwhirl", region: "Kanto", steps: 86111,
    into: [
      { dexId: 186, name: "Politoed" },
      { dexId: 62, name: "Poliwrath" },
    ] },
  { dexId: 215, name: "Sneasel", region: "Johto", steps: 88889,
    into: [
      { dexId: 461, name: "Weavile" },
      { dexId: 903, name: "Sneasler" },
    ] },
  { dexId: 281, name: "Kirlia", region: "Hoenn", steps: 91667,
    into: [
      { dexId: 282, name: "Gardevoir" },
      { dexId: 475, name: "Gallade" },
    ] },
  { dexId: 133, name: "Eevee", region: "Kanto", steps: 94444,
    into: [
      { dexId: 134, name: "Vaporeon" },
      { dexId: 135, name: "Jolteon" },
      { dexId: 136, name: "Flareon" },
      { dexId: 196, name: "Espeon" },
      { dexId: 197, name: "Umbreon" },
      { dexId: 470, name: "Leafeon" },
      { dexId: 471, name: "Glaceon" },
      { dexId: 700, name: "Sylveon" },
    ] },
  { dexId: 935, name: "Charcadet", region: "Paldea", steps: 97222,
    into: [
      { dexId: 936, name: "Armarouge" },
      { dexId: 937, name: "Ceruledge" },
    ] },
  { dexId: 790, name: "Cosmoem", region: "Alola", steps: 100000,
    into: [
      { dexId: 791, name: "Solgaleo" },
      { dexId: 792, name: "Lunala" },
    ] },
];

const NONWILD_MILESTONES = [
  { steps: 10000, dexId: 872, name: 'Snom',        tier: 'common',  region: 'Paldea', method: 'NPC trade', where: 'Scarlet/Violet DLC: NPC trade in Cortondo' },
  { steps: 11154, dexId: 129, name: 'Magikarp',    tier: 'common',  region: 'Kanto', method: 'Purchased', where: 'Red/Blue: salesman on Route 4' },
  { steps: 12308, dexId: 440, name: 'Happiny',     tier: 'common',  region: 'Sinnoh', method: 'Gift egg', where: 'Diamond/Pearl/Platinum: received as an egg from an NPC' },
  { steps: 13462, dexId: 848, name: 'Toxel',       tier: 'common',  region: 'Galar', method: 'Gift', where: 'Sword/Shield: gift from Pokemon Breeder on Route 5' },
  { steps: 14615, dexId: 175, name: 'Togepi',      tier: 'common',  region: 'Johto', method: 'Gift egg', where: 'Gold/Silver/Crystal: Egg from Elm\'s aide' },
  { steps: 15769, dexId: 360, name: 'Wynaut',      tier: 'common',  region: 'Hoenn', method: 'Gift egg', where: 'Ruby/Sapphire/Emerald: hot-springs egg' },
  { steps: 16923, dexId:  29, name: 'Nidoran♀',    tier: 'common',  region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade on Underground Path' },
  { steps: 18077, dexId: 307, name: 'Meditite',    tier: 'common',  region: 'Paldea', method: 'NPC trade', where: 'Scarlet/Violet: League Club trade (Dendra)' },
  { steps: 19231, dexId: 447, name: 'Riolu',       tier: 'common',  region: 'Sinnoh', method: 'Gift egg', where: 'Diamond/Pearl/Platinum: Riley\'s egg on Iron Island' },
  { steps: 20385, dexId:  52, name: 'Meowth',      tier: 'common',  region: 'Paldea', method: 'NPC gift', where: 'Scarlet/Violet: Salvatore\'s reward' },
  { steps: 21538, dexId:  37, name: 'Vulpix',      tier: 'common',  region: 'Hisui', method: 'Gift', where: 'Legends: Arceus: Keaka\'s reward' },
  { steps: 22692, dexId: 374, name: 'Beldum',      tier: 'common',  region: 'Hoenn', method: 'NPC gift', where: 'Ruby/Sapphire/Emerald: Steven\'s house after Hall of Fame' },
  { steps: 23846, dexId: 147, name: 'Dratini',     tier: 'common',  region: 'Kanto / Johto', method: 'Purchased / gift', where: 'Red/Blue: Celadon Game Corner prize; Dragon\'s Den gift in Johto remakes' },
  { steps: 25000, dexId: 209, name: 'Snubbull',    tier: 'common',  region: 'Paldea', method: 'NPC trade', where: 'Scarlet/Violet DLC: League Club trade (Lacey)' },
  { steps: 55000, dexId:  25, name: 'Pikachu',     tier: 'common',  region: 'Kanto / Galar', method: 'Starter / gift', where: 'Yellow: starter; Sword/Shield: save-data gift' },
  { steps: 58462, dexId: 133, name: 'Eevee',       tier: 'common',  region: 'Kanto', method: 'Gift / NPC trade', where: 'Red/Blue: Celadon Mansion gift; later NPC gifts and trades' },
  { steps: 59615, dexId:  86, name: 'Seel',        tier: 'common',  region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade at Cinnabar Lab' },
  { steps: 60769, dexId: 570, name: 'Zorua',       tier: 'common',  region: 'Unova', method: 'Gift', where: 'Black/White: received from N in Driftveil City' },
  { steps: 61923, dexId: 408, name: 'Cranidos',    tier: 'rare', region: 'Sinnoh', method: 'Fossil revival', where: 'Diamond/Pearl/Platinum: Skull Fossil revival' },
  { steps: 63077, dexId: 410, name: 'Shieldon',    tier: 'rare', region: 'Sinnoh', method: 'Fossil revival', where: 'Diamond/Pearl/Platinum: Armor Fossil revival' },
  { steps: 64231, dexId: 347, name: 'Anorith',     tier: 'rare', region: 'Hoenn', method: 'Fossil revival', where: 'Ruby/Sapphire/Emerald: Claw Fossil revived at Devon Corp.' },
  { steps: 65385, dexId: 140, name: 'Kabuto',      tier: 'rare', region: 'Kanto', method: 'Fossil revival', where: 'Red/Blue: Dome Fossil revived at Cinnabar Lab' },
  { steps: 66538, dexId: 345, name: 'Lileep',      tier: 'rare', region: 'Hoenn', method: 'Fossil revival', where: 'Ruby/Sapphire/Emerald: Root Fossil revived at Devon Corp.' },
  { steps: 67692, dexId: 138, name: 'Omanyte',     tier: 'rare', region: 'Kanto', method: 'Fossil revival', where: 'Red/Blue: Helix Fossil revived at Cinnabar Lab' },
  { steps: 68846, dexId: 564, name: 'Tirtouga',    tier: 'rare', region: 'Unova', method: 'Fossil revival', where: 'Black/White: Cover Fossil revival' },
  { steps: 70000, dexId: 636, name: 'Larvesta',    tier: 'rare', region: 'Unova', method: 'Gift egg', where: 'Black/White: egg from a Pokemon Ranger on Route 18' },
  { steps: 71154, dexId: 698, name: 'Amaura',      tier: 'rare', region: 'Kalos', method: 'Fossil revival', where: 'X/Y: Sail Fossil revival' },
  { steps: 72308, dexId: 696, name: 'Tyrunt',      tier: 'rare', region: 'Kalos', method: 'Fossil revival', where: 'X/Y: Jaw Fossil revival' },
  { steps: 73462, dexId:  83, name: 'Farfetch\'d',  tier: 'rare', region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade in Vermilion City' },
  { steps: 74615, dexId: 108, name: 'Lickitung',   tier: 'rare', region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade on Route 18' },
  { steps: 75769, dexId:  95, name: 'Onix',        tier: 'rare', region: 'Johto', method: 'NPC trade', where: 'Gold/Silver/Crystal: NPC trade in Violet City' },
  { steps: 76923, dexId: 446, name: 'Munchlax',    tier: 'rare', region: 'Paldea / Kitakami', method: 'Gift', where: 'Scarlet/Violet DLC: gift at Kitakami Hall' },
  { steps: 78077, dexId: 566, name: 'Archen',      tier: 'rare', region: 'Unova', method: 'Fossil revival', where: 'Black/White: Plume Fossil revival' },
  { steps: 79231, dexId: 351, name: 'Castform',    tier: 'rare', region: 'Hoenn', method: 'Gift', where: 'Ruby/Sapphire/Emerald: Weather Institute scientist gift' },
  { steps: 80385, dexId: 803, name: 'Poipole',     tier: 'rare', region: 'Alola', method: 'Gift', where: 'Ultra Sun/Ultra Moon: gift from the Ultra Recon Squad' },
  { steps: 81538, dexId: 114, name: 'Tangela',     tier: 'rare', region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade at Cinnabar Lab' },
  { steps: 82692, dexId: 107, name: 'Hitmonchan',  tier: 'rare', region: 'Kanto', method: 'Gift', where: 'Red/Blue: Fighting Dojo reward (choose one)' },
  { steps: 83846, dexId: 106, name: 'Hitmonlee',   tier: 'rare', region: 'Kanto', method: 'Gift', where: 'Red/Blue: Fighting Dojo reward (choose one)' },
  { steps: 85000, dexId: 124, name: 'Jynx',        tier: 'rare', region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade in Cerulean City' },
  { steps: 86154, dexId: 122, name: 'Mr. Mime',    tier: 'rare', region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade on Route 2' },
  { steps: 87308, dexId: 101, name: 'Electrode',   tier: 'rare', region: 'Kanto', method: 'NPC trade', where: 'Red/Blue: NPC trade at Cinnabar Lab' },
  { steps: 88462, dexId: 883, name: 'Arctovish',   tier: 'rare', region: 'Galar', method: 'Fossil assembly', where: 'Sword/Shield: fossil combination by Cara Liss' },
  { steps: 89615, dexId: 881, name: 'Arctozolt',   tier: 'rare', region: 'Galar', method: 'Fossil assembly', where: 'Sword/Shield: fossil combination by Cara Liss' },
  { steps: 90769, dexId: 882, name: 'Dracovish',   tier: 'rare', region: 'Galar', method: 'Fossil assembly', where: 'Sword/Shield: fossil combination by Cara Liss' },
  { steps: 91923, dexId: 880, name: 'Dracozolt',   tier: 'rare', region: 'Galar', method: 'Fossil assembly', where: 'Sword/Shield: fossil combination by Cara Liss' },
  { steps: 93077, dexId: 142, name: 'Aerodactyl',  tier: 'rare', region: 'Kanto', method: 'Fossil revival', where: 'Red/Blue: Old Amber revived at Cinnabar Lab' },
  { steps: 94231, dexId: 448, name: 'Lucario',     tier: 'rare', region: 'Kalos', method: 'Gift', where: 'X/Y: Korrina\'s gift at the Tower of Mastery' },
  { steps: 95385, dexId: 772, name: 'Type: Null',  tier: 'rare', region: 'Alola / Galar', method: 'Gift', where: 'Sun/Moon: Aether Paradise gift; Sword/Shield: Battle Tower gift' },
  { steps: 96538, dexId: 131, name: 'Lapras',      tier: 'rare', region: 'Kanto', method: 'Gift', where: 'Red/Blue: Silph Co. employee gift' },
];

const LEGENDARY_MILESTONES = [
  { steps: 100000, dexId: 489, name: 'Phione',       classification: 'Mythical'   },
  { steps: 102200, dexId: 808, name: 'Meltan',        classification: 'Mythical'   },
  { steps: 104400, dexId: 789, name: 'Cosmog',        classification: 'Legendary'  },
  { steps: 106700, dexId: 490, name: 'Manaphy',       classification: 'Mythical'   },
  { steps: 108900, dexId: 251, name: 'Celebi',        classification: 'Mythical'   },
  { steps: 111100, dexId: 488, name: 'Cresselia',     classification: 'Legendary'  },
  { steps: 113300, dexId: 378, name: 'Regice',        classification: 'Legendary'  },
  { steps: 115600, dexId: 377, name: 'Regirock',      classification: 'Legendary'  },
  { steps: 117800, dexId: 379, name: 'Registeel',     classification: 'Legendary'  },
  { steps: 120000, dexId: 144, name: 'Articuno',      classification: 'Legendary'  },
  { steps: 122200, dexId: 146, name: 'Moltres',       classification: 'Legendary'  },
  { steps: 124400, dexId: 145, name: 'Zapdos',        classification: 'Legendary'  },
  { steps: 126700, dexId: 481, name: 'Mesprit',       classification: 'Legendary'  },
  { steps: 128900, dexId: 480, name: 'Uxie',          classification: 'Legendary'  },
  { steps: 131100, dexId: 482, name: 'Azelf',         classification: 'Legendary'  },
  { steps: 133300, dexId: 640, name: 'Virizion',      classification: 'Legendary'  },
  { steps: 135600, dexId: 638, name: 'Cobalion',      classification: 'Legendary'  },
  { steps: 137800, dexId: 639, name: 'Terrakion',     classification: 'Legendary'  },
  { steps: 140000, dexId: 787, name: 'Tapu Bulu',     classification: 'Legendary'  },
  { steps: 142200, dexId: 788, name: 'Tapu Fini',     classification: 'Legendary'  },
  { steps: 144400, dexId: 786, name: 'Tapu Lele',     classification: 'Legendary'  },
  { steps: 146700, dexId: 785, name: 'Tapu Koko',     classification: 'Legendary'  },
  { steps: 148900, dexId: 243, name: 'Raikou',        classification: 'Legendary'  },
  { steps: 151100, dexId: 244, name: 'Entei',         classification: 'Legendary'  },
  { steps: 153300, dexId: 245, name: 'Suicune',       classification: 'Legendary'  },
  { steps: 155600, dexId: 151, name: 'Mew',           classification: 'Mythical'   },
  { steps: 157800, dexId: 492, name: 'Shaymin',       classification: 'Mythical'   },
  { steps: 160000, dexId: 385, name: 'Jirachi',       classification: 'Mythical'   },
  { steps: 162200, dexId: 494, name: 'Victini',       classification: 'Mythical'   },
  { steps: 164400, dexId: 893, name: 'Zarude',        classification: 'Mythical'   },
  { steps: 166700, dexId: 647, name: 'Keldeo',        classification: 'Mythical'   },
  { steps: 168900, dexId: 649, name: 'Genesect',      classification: 'Mythical'   },
  { steps: 171100, dexId: 719, name: 'Diancie',       classification: 'Mythical'   },
  { steps: 173300, dexId: 802, name: 'Marshadow',     classification: 'Mythical'   },
  { steps: 175600, dexId: 807, name: 'Zeraora',       classification: 'Mythical'   },
  { steps: 177800, dexId: 801, name: 'Magearna',      classification: 'Mythical'   },
  { steps: 180000, dexId: 1025, name: 'Pecharunt',    classification: 'Mythical'   },
  { steps: 182200, dexId: 1017, name: 'Ogerpon',      classification: 'Legendary'  },
  { steps: 184400, dexId: 1001, name: 'Wo-Chien',     classification: 'Legendary'  },
  { steps: 186700, dexId: 1014, name: 'Okidogi',      classification: 'Legendary'  },
  { steps: 188900, dexId: 1015, name: 'Munkidori',    classification: 'Legendary'  },
  { steps: 191100, dexId: 1016, name: 'Fezandipiti',  classification: 'Legendary'  },
  { steps: 193300, dexId: 1002, name: 'Chien-Pao',    classification: 'Legendary'  },
  { steps: 195600, dexId: 1003, name: 'Ting-Lu',      classification: 'Legendary'  },
  { steps: 197800, dexId: 1004, name: 'Chi-Yu',       classification: 'Legendary'  },
  { steps: 200000, dexId: 896,  name: 'Glastrier',    classification: 'Legendary'  },
  { steps: 202200, dexId: 897,  name: 'Spectrier',    classification: 'Legendary'  },
  { steps: 204400, dexId: 894,  name: 'Regieleki',    classification: 'Legendary'  },
  { steps: 206700, dexId: 895,  name: 'Regidrago',    classification: 'Legendary'  },
  { steps: 208900, dexId: 891,  name: 'Kubfu',        classification: 'Legendary'  },
  { steps: 211100, dexId: 892,  name: 'Urshifu',      classification: 'Legendary'  },
  { steps: 213300, dexId: 641,  name: 'Tornadus',     classification: 'Legendary'  },
  { steps: 215600, dexId: 642,  name: 'Thundurus',    classification: 'Legendary'  },
  { steps: 217800, dexId: 645,  name: 'Landorus',     classification: 'Legendary'  },
  { steps: 220000, dexId: 485,  name: 'Heatran',      classification: 'Legendary'  },
  { steps: 222200, dexId: 380,  name: 'Latias',       classification: 'Legendary'  },
  { steps: 224400, dexId: 381,  name: 'Latios',       classification: 'Legendary'  },
  { steps: 226700, dexId: 250,  name: 'Ho-Oh',        classification: 'Legendary'  },
  { steps: 228900, dexId: 249,  name: 'Lugia',        classification: 'Legendary'  },
  { steps: 231100, dexId: 717,  name: 'Yveltal',      classification: 'Legendary'  },
  { steps: 233300, dexId: 716,  name: 'Xerneas',      classification: 'Legendary'  },
  { steps: 235600, dexId: 718,  name: 'Zygarde',      classification: 'Legendary'  },
  { steps: 237800, dexId: 646,  name: 'Kyurem',       classification: 'Legendary'  },
  { steps: 240000, dexId: 643,  name: 'Reshiram',     classification: 'Legendary'  },
  { steps: 242200, dexId: 644,  name: 'Zekrom',       classification: 'Legendary'  },
  { steps: 244400, dexId: 898,  name: 'Calyrex',      classification: 'Legendary'  },
  { steps: 246700, dexId: 800,  name: 'Necrozma',     classification: 'Legendary'  },
  { steps: 248900, dexId: 791,  name: 'Solgaleo',     classification: 'Legendary'  },
  { steps: 251100, dexId: 792,  name: 'Lunala',       classification: 'Legendary'  },
  { steps: 253300, dexId: 888,  name: 'Zacian',       classification: 'Legendary'  },
  { steps: 255600, dexId: 889,  name: 'Zamazenta',    classification: 'Legendary'  },
  { steps: 257800, dexId: 890,  name: 'Eternatus',    classification: 'Legendary'  },
  { steps: 260000, dexId: 487,  name: 'Giratina',     classification: 'Legendary'  },
  { steps: 262200, dexId: 484,  name: 'Palkia',       classification: 'Legendary'  },
  { steps: 264400, dexId: 483,  name: 'Dialga',       classification: 'Legendary'  },
  { steps: 266700, dexId: 486,  name: 'Regigigas',    classification: 'Legendary'  },
  { steps: 268900, dexId: 382,  name: 'Kyogre',       classification: 'Legendary'  },
  { steps: 271100, dexId: 383,  name: 'Groudon',      classification: 'Legendary'  },
  { steps: 273300, dexId: 384,  name: 'Rayquaza',     classification: 'Legendary'  },
  { steps: 275600, dexId: 150,  name: 'Mewtwo',       classification: 'Legendary'  },
  { steps: 277800, dexId: 386,  name: 'Deoxys',       classification: 'Mythical'   },
  { steps: 280000, dexId: 720,  name: 'Hoopa',        classification: 'Mythical'   },
  { steps: 282200, dexId: 721,  name: 'Volcanion',    classification: 'Mythical'   },
  { steps: 284400, dexId: 493,  name: 'Arceus',       classification: 'Mythical'   },
  { steps: 286700, dexId: 1007, name: 'Koraidon',     classification: 'Legendary'  },
  { steps: 288900, dexId: 1008, name: 'Miraidon',     classification: 'Legendary'  },
  { steps: 291100, dexId: 1024, name: 'Terapagos',    classification: 'Legendary'  },
  { steps: 293300, dexId: 790,  name: 'Cosmoem',      classification: 'Legendary'  },
  { steps: 295600, dexId: 491,  name: 'Darkrai',      classification: 'Mythical'   },
  { steps: 297800, dexId: 648,  name: 'Meloetta',     classification: 'Mythical'   },
  { steps: 300000, dexId: 809,  name: 'Melmetal',     classification: 'Mythical'   },
];

// Stage-1 Pokémon that can evolve — used as Day Care guest
const DAYCARE_POOL = [
  1,4,7,10,13,16,19,21,23,25,27,29,32,35,37,39,41,43,46,48,50,52,54,56,58,
  60,63,66,69,72,74,77,79,81,84,86,88,90,92,96,98,100,102,104,109,111,116,
  118,120,129,133,138,140,152,155,158,161,163,165,167,170,172,173,174,175,
  177,179,183,187,190,193,194,204,209,216,218,220,223,228,231,236,238,239,
  240,246,252,255,258,261,263,270,273,276,278,280,285,287,290,293,296,303,
  304,311,312,315,316,318,322,325,328,331,333,339,341,343,345,347,353,360,
  361,363,371,374,387,390,393,396,399,401,403,406,408,410,412,418,420,425,
  427,431,433,436,438,440,443,446,447,449,451,453,456,458,495,498,501,504,
  507,509,511,513,515,519,522,524,529,532,535,543,546,551,554,559,564,566,
  568,570,572,574,577,580,582,585,588,590,592,595,599,602,605,607,610,613,
  616,618,621,622,624,627,629,631,633,
];

function initDaycare() {
  return {
    status: 'available',  // 'available' | 'active' | 'cooldown'
    pokemon: null,        // { dexId, name, sprite, types }
    startDate: null,
    stepsAccumulated: 0,
    cooldownUntil: null,
  };
}

function pickFromPool(tier, ownedDexIds) {
  const pool = POOLS[tier];
  if (!pool) return POOLS.epic[Math.floor(Math.random() * POOLS.epic.length)];
  return pool[Math.floor(Math.random() * pool.length)];
}

// ─── PokeAPI ──────────────────────────────────────────────────────────────

function pokemonSpriteUrl(dexId) {
  return `https://assets.pokemon.com/assets/cms2/img/pokedex/full/${String(dexId).padStart(3, '0')}.png`;
}

async function fetchPokemonById(id) {
  const res = await fetch(`https://pokeapi.co/api/v2/pokemon/${id}`);
  if (!res.ok) throw new Error(`PokeAPI ${res.status}`);
  const data = await res.json();
  return {
    dexId: data.id,
    name: data.name,
    sprite: pokemonSpriteUrl(data.id),
    types: data.types.map(t => t.type.name),
  };
}

// ─── PokeAPI — evolution chain ────────────────────────────────────────────

async function isBaseForm(dexId) {
  const res = await fetch(`https://pokeapi.co/api/v2/pokemon-species/${dexId}`);
  if (!res.ok) return true; // assume base if API fails
  const data = await res.json();
  return data.evolves_from_species === null;
}

async function fetchBaseFormPokemon(tier, ownedDexIds, maxTries = 10) {
  for (let i = 0; i < maxTries; i++) {
    const id = pickFromPool(tier, ownedDexIds);
    if (await isBaseForm(id)) {
      return await fetchPokemonById(id);
    }
  }
  // fallback: return whatever we get on the last try
  return await fetchPokemonById(pickFromPool(tier, ownedDexIds));
}

// PokeAPI puts Phione in Manaphy's evolution chain, but Phione never evolves
// in any game — left alone it offers a bar that would hand over a free Manaphy.
const NEVER_EVOLVES = new Set([489]);

// What a step up the chain costs. Taken from the species' own position, not
// from how many times this app has evolved it: a rare pulled from a pack is
// already a second-stage Pokémon even though the app has never touched it.
const EVOLVE_COST_FIRST = 50000;
const EVOLVE_COST_LATER = 100000;
const evolveCostFor = p =>
  (p?.hasPreEvo === true || (p?.timesEvolved || 0) > 0) ? EVOLVE_COST_LATER : EVOLVE_COST_FIRST;

// Walks the chain once and answers both questions: what it becomes next, and
// whether anything comes before it.
async function fetchEvoInfo(dexId) {
  if (NEVER_EVOLVES.has(Number(dexId))) return { next: null, hasPreEvo: null };
  const specRes = await fetch(`https://pokeapi.co/api/v2/pokemon-species/${dexId}`);
  if (!specRes.ok) return { next: null, hasPreEvo: null };
  const spec = await specRes.json();
  const chainRes = await fetch(spec.evolution_chain.url);
  if (!chainRes.ok) return { next: null, hasPreEvo: null };
  const { chain } = await chainRes.json();

  const idOf = node => parseInt(node.species.url.split('/').filter(Boolean).pop());

  // depth 0 is the base form, so anything deeper has a pre-evolution
  function find(node, depth) {
    if (idOf(node) === Number(dexId)) {
      return {
        next: node.evolves_to.length ? idOf(node.evolves_to[0]) : null,
        hasPreEvo: depth > 0,
      };
    }
    for (const child of node.evolves_to) {
      const r = find(child, depth + 1);
      if (r) return r;
    }
    return null;
  }

  // not found in its own chain shouldn't happen, but null beats a wrong price
  return find(chain, 0) || { next: null, hasPreEvo: null };
}

async function fetchEvolution(dexId) {
  return (await fetchEvoInfo(dexId)).next;
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function daysBetween(a, b) {
  const da = new Date(a + 'T00:00:00');
  const db = new Date(b + 'T00:00:00');
  return Math.floor((db - da) / 86400000);
}

// Days in a month that met a step goal, counted from history. Today is folded
// in separately because it does not reach stepHistory until the rollover, and
// via a map so a day present in both cannot be counted twice.
function daysMeetingGoal(stepHistory, month, goal, todayDate, todaySteps) {
  const map = {};
  (stepHistory || []).forEach(e => {
    if (e.date.startsWith(month)) map[e.date] = e.steps;
  });
  if (todayDate && todayDate.startsWith(month) && todaySteps) map[todayDate] = todaySteps;
  return Object.values(map).filter(s => s >= goal).length;
}

// Consecutive days up to today whose steps met a threshold, read straight from
// history so it can never drift from the logged data. Counting starts at
// yesterday when today has not reached the threshold yet, so a day still in
// progress doesn't read as a broken streak.
function liveStreak(stepHistory, todayDate, todaySteps, min) {
  const map = {};
  (stepHistory || []).forEach(e => { map[e.date] = e.steps; });
  if (todaySteps) map[todayDate] = todaySteps;
  let d = (map[todayDate] || 0) >= min ? todayDate : addDays(todayDate, -1);
  let n = 0;
  while ((map[d] || 0) >= min) { n++; d = addDays(d, -1); }
  return n;
}

// How long a vault freeze still has to run. The freeze is purely time-based —
// nothing clears it early, so this is the only thing that lifts it.
function vaultFreezeLeft(until) {
  const ms = (until || 0) - Date.now();
  if (ms <= 0) return null;
  const mins = ms / 60000;
  if (mins < 60) {
    const m = Math.max(1, Math.round(mins));
    return `${m} min left`;
  }
  const hours = mins / 60;
  if (hours < 24) {
    const h = Math.round(hours);
    return `${h} hour${h !== 1 ? 's' : ''} left`;
  }
  const d = Math.ceil(hours / 24);
  return `${d} day${d !== 1 ? 's' : ''} left`;
}

function getCollectorLevel(totalSteps) {
  return Math.floor(totalSteps / 50000) + 1;
}

function getRegion(dexId) {
  if (dexId <= 151) return 'Kanto';
  if (dexId <= 251) return 'Johto';
  if (dexId <= 386) return 'Hoenn';
  if (dexId <= 493) return 'Sinnoh';
  if (dexId <= 649) return 'Unova';
  if (dexId <= 721) return 'Kalos';
  if (dexId <= 809) return 'Alola';
  if (dexId <= 905) return 'Galar';
  return 'Paldea';
}

function fmtNum(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

function fmtFull(n) {
  return n.toLocaleString();
}

function makeUID() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// The reverse of makeUID, for entries saved before they carried a date.
// makeUID ends in Date.now() in base36 (8 chars for any year from 2004 to
// 2059); the wedding-victory uids spell the timestamp out. Anything else, or
// anything outside the app's own lifetime, is left blank rather than guessed.
function dateFromUID(uid) {
  if (typeof uid !== 'string') return null;
  let ms = null;
  const wc = uid.match(/^wc-\d{4}-\d{2}-\d+-(\d{13})/);
  if (wc) ms = Number(wc[1]);
  else if (/^[0-9a-z]{12,}$/.test(uid)) ms = parseInt(uid.slice(-8), 36);
  if (!ms || ms < 1704067200000 || ms > Date.now() + 864e5) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function defaultState(steps) {
  return {
    initialized: true,
    todayDate: todayString(),
    todaySteps: steps,
    spendableSteps: steps,
    totalStepsWalked: steps,
    lifetimeVaultDeposits: 0,
    vaultMilestonesUnlocked: [],
    collectorLevel: 1,
    stepVault: 0,
    packInventory: { common: 0, rare: 0, epic: 0, legendary: 0 },
    pokemon: [],
    achievements: {
      firstPokemon: false, firstDuplicate: false, firstRare: false,
      firstEpic: false, firstLegendary: false, fullTeam: false,
      steps100k: false, steps500k: false, steps1m: false,
    },
    streakDays: 0,
    bestStreak: 0,
    lastStreakDate: null,
    streak10k: 0,
    bestStreak10k: 0,
    lastStreak10kDate: null,
    bestDay: steps,
    bestDayDate: todayString(),
    loan: initLoan(),
    egg: initEgg(),
    debtTrap: initDebtTrap(),
    vaultFrozenUntil: null,
    buddy: null,
    fasting: initFasting(),
    sugar: initSugar(),
    daycare: initDaycare(),
    totalDistanceCovered: 0,
    homeStats: [...HOME_STATS_DEFAULT],
    monthBadges: {},              // '2026-12': ['silver','golden']
    monthBadgeHaul: {},           // '2026-12': { silver: { pokemon: [...], freeEvolutions } }
    monthlyChallenge: null,
    claimedLegendaryMilestones: [],
    stepHistory: [],
    evolutionLog: [],
    caughtDex: [],
    timing: initTiming(),
    weight: initWeight(),
    wifeChallenge: initWifeChallenge(),
    weddingChallenge: initWeddingChallenge(),
    challengeLog: [],
    freeEvolutionCredits: 0,
    water: initWater(),
    eggQueue: 0,
    claimedStarterRegions: [],
    claimedTrainers: [],
    claimedVaultMilestones: [],
    rnChallenge: { claimedReward: false, penaltyApplied: false },
    prudhviChallenge: { claimedReward: false, penaltyApplied: false },
    prudhviWeddingChallenge: { claimedReward: false, penaltyApplied: false },
    singaporeTrip: { claimedReward: false, penaltyApplied: false },
    novChallenge: { claimedReward: false, penaltyApplied: false },
    decChallenge: { claimedReward: false, penaltyApplied: false },
    runChallenge: initRunChallenge(),
    boostInventory: {},            // itemId -> how many are owned, unaimed
    activeBoosts: [],              // [{ tier, dexId, grade }] — aim as many as you own
    weightGoal: { claimedReward: false },
    buddyFrozenUntil: null,
    sweets: initQuotaChallenge(),
    rice: initQuotaChallenge(),
    rameez: initRameez(),
    ganji: initDayChallenge('ganji'),
    acv: initDayChallenge('acv'),
    twoMeals: initDayChallenge('twoMeals'),
    eatWindow: initDayChallenge('eatWindow'),
  };
}

// true when the primary save was unreadable and the backup was used instead
let loadedFromBackup = false;

// ─── One missed day, applied to each system that counts them ─────────────
// Extracted so the rollover can charge a day the app was never opened on.
// Each takes the already-decided "this day was missed" and applies it once.

function applyLoanMiss(saved) {
  if (saved.loan?.status !== 'active') return saved;
  if (!saved.loan.graceUsed) {
    return { ...saved, loan: { ...saved.loan, graceUsed: true } };
  }
  // second miss — default, release the Pokémon, advance with the next-threshold penalty
  return {
    ...saved,
    pokemon: (saved.pokemon || []).filter(p => p.uid !== saved.loan.pokemonUid),
    loan: { index: saved.loan.index + 1, status: 'locked', pokemon: null, pokemonUid: null, startDate: null, daysCompleted: 0, graceUsed: false, lastPaidDate: null, prevDefaulted: true },
  };
}

function applyDebtTrapMiss(saved, today) {
  const dt = saved.debtTrap;
  if (dt?.status !== 'active') return saved;
  const missedDays = (dt.missedDays || 0) + 1;
  const daysCompounded = dt.daysCompounded + dt.compoundRate;
  const defaulted = missedDays >= 5
    || dt.daysCompleted + (dt.duration - missedDays * dt.compoundRate) <= 0;

  if (!defaulted) {
    return { ...saved, debtTrap: { ...dt, missedDays, daysCompounded } };
  }
  const newDefaultCount = dt.defaultCount + 1;
  const faction = dt.faction || 'Debt Trap';
  const next = {
    ...saved,
    challengeLog: [{ date: today, type: 'debtTrap', tier: null, outcome: `Defaulted on ${faction} deal — ${dt.daysCompleted} day${dt.daysCompleted !== 1 ? 's' : ''} completed` }, ...(saved.challengeLog || [])],
    pokemon: (saved.pokemon || []).filter(
      p => p.uid !== dt.collateralUid && p.uid !== dt.legendaryCompanionUid
    ),
    debtTrap: generateDebtTrap(dt.index + 1, newDefaultCount),
  };
  if (dt.index >= 3) {
    next.vaultFrozenUntil = Date.now() + (3 + newDefaultCount) * 24 * 60 * 60 * 1000;
  }
  return next;
}

function applyFastingMiss(saved, today) {
  const fa = saved.fasting?.active;
  if (fa?.status !== 'running') return saved;
  const newMissed = (fa.missedDays || 0) + 1;
  if (newMissed > (fa.graceDays ?? 1)) {
    let next = applyFastingPenalty(saved, fa.penalty);
    next.fasting = { ...next.fasting, active: { ...fa, status: 'failed' } };
    next.challengeLog = [{ date: today, type: 'fasting', tier: fa.tier, outcome: `Failed — exceeded grace days` }, ...(next.challengeLog || [])];
    return next;
  }
  return { ...saved, fasting: { ...saved.fasting, active: { ...fa, missedDays: newMissed } } };
}

function loadState() {
  try {
    const readKey = (key) => {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);          // throws on a truncated write
      return parsed?.initialized ? { parsed, raw } : null;
    };

    let hit = null;
    try { hit = readKey(LS_KEY); } catch { hit = null; }
    if (!hit) {
      // primary missing or corrupt — fall back rather than starting fresh on top of it
      try { hit = readKey(LS_BACKUP_KEY); } catch { hit = null; }
      if (hit) loadedFromBackup = true;
    }
    if (!hit) return null;                      // genuinely no save yet

    // this copy parsed cleanly, so promote it to the known-good snapshot
    try { localStorage.setItem(LS_BACKUP_KEY, hit.raw); } catch {}

    let saved = hit.parsed;
    // Migrate older saves
    if (!saved.loan) saved.loan = initLoan();
    if (!saved.egg)  saved.egg  = initEgg();
    if (!saved.egg.eggV2Reset) saved.egg = { ...saved.egg, vaultBaseline: saved.lifetimeVaultDeposits || 0, eggV2Reset: true, status: saved.egg.status === 'available' ? 'waiting' : saved.egg.status };
    if (!saved.debtTrap) saved.debtTrap = initDebtTrap();
    if (saved.vaultFrozenUntil === undefined) saved.vaultFrozenUntil = null;
    if (saved.buddy === undefined) saved.buddy = null;
    if (!saved.fasting) saved.fasting = initFasting();
    // Migrate active fasting challenge to new format
    if (saved.fasting?.active && saved.fasting.active.graceDays === undefined) {
      saved.fasting = {
        ...saved.fasting,
        active: { ...saved.fasting.active, graceDays: 1, missedDays: 0, status: 'failed' }
      };
    }
    if (!saved.sugar) saved.sugar = initSugar();
    if (!saved.daycare) saved.daycare = initDaycare();
    if (!saved.stepHistory) saved.stepHistory = [];
    if (!saved.evolutionLog) saved.evolutionLog = [];
    if (!saved.timing) saved.timing = initTiming();
    if (!saved.weight) saved.weight = initWeight();
    if (!saved.weight.history) {
      saved.weight = {
        ...saved.weight,
        history: saved.weight.lastKg
          ? [{ date: saved.weight.lastChangeDate || todayString(), kg: saved.weight.lastKg }]
          : [],
      };
    }
    if (!saved.wifeChallenge) saved.wifeChallenge = initWifeChallenge();
    if (!saved.wifeChallenge.defeatedMonths) saved.wifeChallenge = { ...saved.wifeChallenge, defeatedMonths: [] };
    if (!saved.weddingChallenge) saved.weddingChallenge = initWeddingChallenge();
    if (!saved.challengeLog) saved.challengeLog = [];
    // written from 29 places with no cap, so bound it here rather than at each
    if (saved.challengeLog.length > MAX_CHALLENGE_LOG) {
      saved.challengeLog = saved.challengeLog.slice(0, MAX_CHALLENGE_LOG);
    }
    if (saved.freeEvolutionCredits === undefined) saved.freeEvolutionCredits = 0;
    if (!saved.water) saved.water = initWater();
    if (!saved.water.history) {
      // One-time backfill. The Rameez log is the only place past water totals
      // were ever written down, so seed from it rather than starting blank.
      const seeded = Object.entries(saved.rameez?.log || {})
        .filter(([, e]) => e && e.water !== '' && e.water != null)
        .map(([date, e]) => ({ date, ml: Math.round(Number(e.water) * 1000) }))
        .filter(e => !isNaN(e.ml));
      if (saved.water.todayDate && saved.water.todayMl > 0
          && !seeded.some(e => e.date === saved.water.todayDate)) {
        seeded.push({ date: saved.water.todayDate, ml: saved.water.todayMl });
      }
      saved.water = { ...saved.water, history: seeded.sort((a, b) => (a.date < b.date ? 1 : -1)) };
    }
    if (!saved.calories) saved.calories = { todayDate: null, consumed: 0, burnt: 0, logged: false, history: [] };
    if (!saved.rnChallenge) saved.rnChallenge = { claimedReward: false, penaltyApplied: false };
    if (!saved.prudhviChallenge) saved.prudhviChallenge = { claimedReward: false, penaltyApplied: false };
    if (!saved.prudhviWeddingChallenge) saved.prudhviWeddingChallenge = { claimedReward: false, penaltyApplied: false };
    if (!saved.singaporeTrip) saved.singaporeTrip = { claimedReward: false, penaltyApplied: false };
    if (!saved.novChallenge) saved.novChallenge = { claimedReward: false, penaltyApplied: false };
    if (!saved.decChallenge) saved.decChallenge = { claimedReward: false, penaltyApplied: false };
    if (!saved.runChallenge) saved.runChallenge = initRunChallenge();
    if (!saved.boostInventory) saved.boostInventory = {};
    if (!saved.activeBoosts) saved.activeBoosts = [];
    // was one slot per tier, keyed by tier; now a list, so four boosts can sit
    // on four different Pokémon
    if (!Array.isArray(saved.activeBoosts)) {
      saved.activeBoosts = Object.entries(saved.activeBoosts)
        .filter(([, a]) => a && a.dexId)
        .map(([tier, a]) => ({ tier, dexId: Number(a.dexId), grade: a.grade }));
    }
    if (!saved.weightGoal) saved.weightGoal = { claimedReward: false };
    if (saved.buddyFrozenUntil === undefined) saved.buddyFrozenUntil = null;
    Object.keys(QUOTA_CHALLENGES).forEach(k => { if (!saved[k]) saved[k] = initQuotaChallenge(); });
    if (!saved.rameez) saved.rameez = initRameez();
    // Retired on 2026-12-29. One-time, so a later Resume is not undone on the
    // next load.
    if (!saved.rameezRetired) {
      saved.rameez = { ...saved.rameez, discontinued: true };
      saved.rameezRetired = true;
    }
    if (saved.rameez.rewardClaimed === undefined) saved.rameez = { ...saved.rameez, rewardClaimed: false };
    if (!saved.ganji) saved.ganji = initDayChallenge('ganji');
    if (!saved.acv) saved.acv = initDayChallenge('acv');
    if (!saved.twoMeals) saved.twoMeals = initDayChallenge('twoMeals');
    if (!saved.eatWindow) saved.eatWindow = initDayChallenge('eatWindow');
    if (saved.water.milestonesCleared === undefined) saved.water = { ...saved.water, milestonesCleared: 0 };
    if (saved.eggQueue === undefined) saved.eggQueue = 0;
    if (!saved.claimedStarterRegions) saved.claimedStarterRegions = [];
    if (!saved.claimedTrainers) saved.claimedTrainers = [];
    if (!saved.claimedVaultMilestones) saved.claimedVaultMilestones = [];
    if (!saved.totalDistanceCovered) saved.totalDistanceCovered = 0;
    if (!saved.monthBadges) saved.monthBadges = {};
    if (!saved.monthBadgeHaul) saved.monthBadgeHaul = {};
    // older saves predate the pickable stat boxes, and a stat removed from the
    // catalogue must not leave an empty slot behind
    saved.homeStats = (Array.isArray(saved.homeStats) ? saved.homeStats : HOME_STATS_DEFAULT)
      .filter(id => OVERALL_STATS.some(st => st.id === id))
      .slice(0, HOME_STATS_MAX);
    if (!saved.homeStats.length) saved.homeStats = [...HOME_STATS_DEFAULT];
    if (!saved.claimedLegendaryMilestones) saved.claimedLegendaryMilestones = [];
    if (saved.monthlyChallenge && !saved.monthlyChallenge.claimedTiers) {
      // the ladder used to pay one tier a month; whatever was taken stays taken
      const old = saved.monthlyChallenge.claimedPct;
      saved.monthlyChallenge = {
        ...saved.monthlyChallenge,
        claimedTiers: (old === null || old === undefined) ? [] : [old],
      };
      delete saved.monthlyChallenge.claimedPct;
    }
    if (!saved.monthlyChallenge) {
      const augSteps = (saved.stepHistory || []).filter(e => e.date.startsWith('2026-08')).reduce((s, e) => s + e.steps, 0);
      const septTarget = augSteps ? Math.round(augSteps * 1.05) : 326597;
      saved.monthlyChallenge = { month: '2026-09', target: septTarget, baseMonth: '2026-08', baseSteps: augSteps, streak: 1, pendingClaim: null, history: [] };
    }
    // Two paths used to stack a duplicate onto the existing entry as `count`
    // instead of storing it. Nothing has read that number since the badge it
    // was built for was removed, so those Pokémon were invisible: split them
    // back out into real entries.
    if (!saved.dupesUnstacked && saved.pokemon) {
      const out = [];
      saved.pokemon.forEach(p => {
        const { count, ...rest } = p;
        out.push(rest);
        // the extras are plain copies — buddy steps and team slot stay with the original
        for (let i = 1; i < (count || 1); i++) {
          out.push({ ...rest, uid: makeUID(), buddySteps: 0, onTeam: false, isLoan: false });
        }
      });
      saved.pokemon = out;
      saved.dupesUnstacked = true;
    }
    // The loan and wedding-victory Pokémon were stored without a caught date.
    // Both uid formats carry the moment they were made, so read it back rather
    // than leaving them blank.
    if (saved.pokemon) {
      saved.pokemon = saved.pokemon.map(p => p.caughtDate ? p : { ...p, caughtDate: dateFromUID(p.uid) || undefined });
    }
    // One-time fix: reset nextEvoDexId for evolved pokemon so background checker re-validates final-form status
    if (!saved.evolvedNextEvoFixed && saved.pokemon) {
      saved.pokemon = saved.pokemon.map(p => (p.timesEvolved > 0) ? { ...p, nextEvoDexId: undefined } : p);
      saved.evolvedNextEvoFixed = true;
    }
    // A save made before NEVER_EVOLVES has Phione cached as evolving into
    // Manaphy. Clearing the cached answer lets the checker re-ask and get null.
    if (!saved.phioneEvoFixed && saved.pokemon) {
      saved.pokemon = saved.pokemon.map(p => (Number(p.dexId) === 489 ? { ...p, nextEvoDexId: undefined } : p));
      saved.phioneEvoFixed = true;
    }
    // Clean up old sequential milestone state if present
    delete saved.nextVaultMilestoneIdx;
    delete saved.pendingStarters;
    // Seed caughtDex from existing pokemon on first migration
    if (!saved.caughtDex || saved.caughtDex.length === 0) {
      saved.caughtDex = [...new Set((saved.pokemon || []).map(p => p.dexId))];
    }
    // Add 10k streak fields if missing (new, never existed before)
    if (saved.streak10k === undefined) {
      saved.streak10k = 0;
      saved.bestStreak10k = 0;
      saved.lastStreak10kDate = null;
    }

    // Fix broken GitHub raw sprite URLs → official Pokémon CDN
    // Also ensure per-Pokémon buddySteps and migrate global buddySteps
    if (Array.isArray(saved.pokemon)) {
      saved.pokemon = saved.pokemon.map(p => ({
        ...(p.sprite && p.sprite.includes('raw.githubusercontent.com') ? { ...p, sprite: pokemonSpriteUrl(p.dexId) } : p),
        buddySteps: p.buddySteps !== undefined ? p.buddySteps : 0,
      }));
      // One-time migration: move global buddySteps to the buddy Pokémon
      if (saved.buddy && saved.buddySteps > 0) {
        saved.pokemon = saved.pokemon.map(p =>
          p.uid === saved.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + saved.buddySteps } : p
        );
      }
    }
    saved.buddySteps = undefined;
    if (saved.loan?.pokemon?.sprite?.includes('raw.githubusercontent.com')) {
      saved.loan.pokemon.sprite = pokemonSpriteUrl(saved.loan.pokemon.dexId);
    }


    // Expire unclaimed egg
    if (saved.egg?.status === 'available' && Date.now() > saved.egg.availableUntil) {
      saved.egg = { ...initEgg(saved.lifetimeVaultDeposits || 0), index: saved.egg.index + 1 };
    }

    // Daily reset
    const today = todayString();
    if (saved.todayDate !== today) {
      // Check loan daily payment for the day that just ended
      if (saved.loan.status === 'active' && saved.loan.lastPaidDate !== saved.todayDate) {
        saved = applyLoanMiss(saved);
      }
      // Debt Trap miss check
      if (saved.debtTrap?.status === 'active'
          && saved.debtTrap.lastPaidDate !== saved.todayDate
          && saved.todaySteps < saved.debtTrap.dailyTarget) {
        saved = applyDebtTrapMiss(saved, today);
      }
      // Break streaks if yesterday's steps fell short
      if (saved.todaySteps === 0) {
        saved.streakDays = 0;
        saved.lastStreakDate = null;
      }
      if (saved.todaySteps < 10000) {
        saved.streak10k = 0;
        saved.lastStreak10kDate = null;
      }
      // Fasting streak miss check — grace days allowed
      // User logs the fast the NEXT morning, so give a full day before counting a miss.
      // Only penalise if gap > 1 day (last log was 2+ days ago).
      if (saved.fasting?.active?.status === 'running') {
        const fa = saved.fasting.active;
        const yesterday = saved.todayDate; // saved.todayDate is yesterday at this point
        const lastRef = fa.lastLogDate || addDays(fa.startDate, -1);
        if (daysBetween(lastRef, yesterday) > 1) {
          saved = applyFastingMiss(saved, today);
        }
      }
      // Expire frozen Pokémon
      if (saved.fasting?.frozenPokemon && today > saved.fasting.frozenPokemon.until) {
        saved.fasting = { ...saved.fasting, frozenPokemon: null };
      }
      // Sugar Control window expiry
      if (saved.sugar?.active?.status === 'running') {
        const sa = saved.sugar.active;
        const windowEnd = addDays(sa.startDate, sa.window);
        if (today > windowEnd) {
          saved = applySugarPenalty(saved, sa.penalty);
          saved.sugar = { ...saved.sugar, active: { ...sa, status: 'failed' } };
          saved.challengeLog = [{ date: today, type: 'sugar', tier: sa.tier, outcome: 'Failed — window expired' }, ...(saved.challengeLog || [])];
        }
      }
      if (saved.sugar?.frozenPokemon && today > saved.sugar.frozenPokemon.until) {
        saved.sugar = { ...saved.sugar, frozenPokemon: null };
      }
      // Day Care cooldown expiry
      if (saved.daycare?.status === 'cooldown' && saved.daycare.cooldownUntil && today >= saved.daycare.cooldownUntil) {
        saved.daycare = initDaycare();
      }
      // Water intake daily streak check
      {
        const w = saved.water || initWater();
        const goalMet = (w.todayMl || 0) >= WATER_GOAL_ML;
        const wasYesterday = w.todayDate === saved.todayDate; // saved.todayDate is yesterday here
        if (wasYesterday && goalMet) {
          const newStreak = (w.streak || 0) + 1;
          const mc = w.milestonesCleared || 0;
          const milestone = WATER_MILESTONES.find(m => m.days > mc && m.days <= newStreak);
          saved.water = { ...w, todayMl: 0, todayDate: today, streak: newStreak, lastStreakDate: w.todayDate, pendingReward: milestone ? milestone.days : w.pendingReward };
        } else if (wasYesterday && !goalMet) {
          saved.water = { ...initWater(), todayDate: today, history: w.history || [] };
        } else {
          saved.water = { ...w, todayMl: 0, todayDate: today };
        }
      }
      // Timing streak — if yesterday wasn't logged, reset streak
      if (saved.timing?.streak > 0 && saved.timing.lastLogDate !== saved.todayDate) {
        const oldStreak = saved.timing.streak;
        saved.timing = { ...saved.timing, streak: 0, claimedMilestones: [], pendingReward: null };
        saved.challengeLog = [{ date: today, type: 'timing', tier: null, outcome: `Streak broke at ${oldStreak} day${oldStreak !== 1 ? 's' : ''}` }, ...(saved.challengeLog || [])];
      }
      // Log completed day before resetting
      if (saved.todaySteps > 0) {
        saved.stepHistory = [
          { date: saved.todayDate, steps: saved.todaySteps },
          ...(saved.stepHistory || []),
        ].slice(0, MAX_STEP_HISTORY);
      }
      // Monthly challenge month rollover
      if (saved.monthlyChallenge) {
        const mc = saved.monthlyChallenge;
        const todayMonth = today.slice(0, 7);
        if (mc.month && todayMonth > mc.month && !mc.pendingClaim) {
          const actual = (saved.stepHistory || []).filter(e => e.date.startsWith(mc.month)).reduce((s, e) => s + e.steps, 0);
          const won = actual >= mc.target;
          const pctOver = won ? Math.round(((actual - mc.target) / mc.target) * 100) : null;
          const newStreak = won ? (mc.streak || 0) + 1 : 0;
          const increment = Math.max(5000, Math.round(actual * 0.05));
          // whatever was claimed mid-month is already paid; only a rung climbed
          // after the last claim is still owed
          const taken = mc.claimedTiers || [];
          const leftOver = monthlyRungsReached(pctOver, mc.streak || 0)
            .filter(r => !taken.includes(r.pct)).map(r => r.pct);
          saved.monthlyChallenge = {
            month: todayMonth,
            target: actual + increment,
            baseMonth: mc.month,
            baseSteps: actual,
            streak: newStreak,
            // rungs passed but never collected stay claimable after the month ends
            pendingClaim: leftOver.length ? { month: mc.month, pcts: leftOver, streak: mc.streak || 0 } : null,
            claimedTiers: [],          // the new month starts with nothing collected
            history: [...(mc.history || []), { month: mc.month, target: mc.target, actual, won, pctOver }],
          };
        }
      }
      // ── Days the app was never opened ──────────────────────────────
      // Every check above charges exactly one day, so a three-day absence used
      // to cost the same as a single missed day — making disappearing cheaper
      // than showing up and failing. Charge the remaining days here. They are
      // silent by definition: no steps logged, no payments, no fasts recorded.
      {
        const elapsed = daysBetween(saved.todayDate, today);
        const silentDays = Math.min(Math.max(0, elapsed - 1), 365);   // bound a corrupt date
        for (let i = 0; i < silentDays; i++) {
          saved = applyLoanMiss(saved);
          saved = applyDebtTrapMiss(saved, today);
          saved = applyFastingMiss(saved, today);
        }
      }

      saved.todayDate = today;
      saved.todaySteps = 0;
      saved.spendableSteps = 0;
      saved.packInventory = { common: 0, rare: 0, epic: 0, legendary: 0 };
      // freeEvolutionCredits deliberately survives the rollover: 20 of them from a
      // Diamond month would be unusable if they had to be spent the same day
    }

    // ── A week of silence fails a day or quota challenge ──────────────
    // Recorded rather than derived: logging again after the fact must not
    // quietly revive something that has already been lost.
    //
    // The clock starts the day the rule shipped, not the day a challenge was
    // last touched. Without this, every challenge already past a week of
    // silence would fail on the first load and charge for a rule that did not
    // exist when the silence happened.
    if (!saved.idleRuleFrom) saved.idleRuleFrom = today;
    const idleSince = d => (d && d > saved.idleRuleFrom ? d : saved.idleRuleFrom);

    Object.keys(DAY_CHALLENGES).forEach(k => {
      let c = saved[k];
      if (!c || c.failedOn || c.claimedReward) return;
      if ((c.daysDone || 0) >= DAY_CHALLENGES[k].target) return;   // finished, waiting to be claimed
      const cfgStart = DAY_CHALLENGES[k].start;
      if (cfgStart && today < cfgStart) return;                    // has not begun
      // a start date that moves after a save was written must not leave the
      // idle clock running from the date it used to have
      if (!c.startedOn || (cfgStart && c.startedOn < cfgStart)) {
        c = { ...c, startedOn: cfgStart || today };
        saved[k] = c;
        if (!cfgStart) return;      // stamped today — nothing to measure yet
      }
      const last = idleSince(c.lastLogDate || c.startedOn);
      if (daysBetween(last, today) > IDLE_FAIL_DAYS) {
        const { pokemon, released } = releaseCommons(saved, IDLE_FAIL_PENALTY);
        saved.pokemon = pokemon;
        saved[k] = { ...c, failedOn: today, failedAfter: last, releasedNames: released.map(p => p.name) };
        saved.challengeLog = [{ date: today, type: k, tier: null,
          outcome: `${DAY_CHALLENGES[k].title} — failed: nothing logged since ${last} — ${released.length} common released: ${released.map(p => p.name).join(', ') || 'none left to release'}` },
          ...(saved.challengeLog || [])];
      }
    });
    Object.keys(QUOTA_CHALLENGES).forEach(k => {
      const cfg = QUOTA_CHALLENGES[k];
      const c = saved[k];
      if (!c || c.failedOn || c.finalClaimed) return;
      // only while the window is open — a gap after the last day cannot lose
      // a reward that was already earned
      if (today < cfg.start || today > quotaEndDate(k)) return;
      const logged = Object.keys(c.log || {}).sort();
      const last = idleSince(logged.length ? logged[logged.length - 1] : cfg.start);
      if (daysBetween(last, today) > IDLE_FAIL_DAYS) {
        const { pokemon, released } = releaseCommons(saved, IDLE_FAIL_PENALTY);
        saved.pokemon = pokemon;
        saved[k] = { ...c, failedOn: today, failedAfter: last, releasedNames: released.map(p => p.name) };
        saved.challengeLog = [{ date: today, type: k, tier: null,
          outcome: `${cfg.title} — failed: nothing logged since ${last} — ${released.length} common released: ${released.map(p => p.name).join(', ') || 'none left to release'}` },
          ...(saved.challengeLog || [])];
      }
    });

    // Credit loan if today's steps already meet the daily requirement
    // (covers: took loan then reloaded same day, or already had enough steps before taking loan)
    if (saved.loan?.status === 'active' && saved.todaySteps >= LOAN_DAILY_REQ && saved.loan.lastPaidDate !== saved.todayDate) {
      const newDays = (saved.loan.daysCompleted || 0) + 1;
      if (newDays >= LOAN_REPAY_DAYS) {
        saved.pokemon = (saved.pokemon || []).map(p => p.uid === saved.loan.pokemonUid ? { ...p, isLoan: false } : p);
        saved.loan = { index: saved.loan.index + 1, status: 'locked', pokemon: null, pokemonUid: null, startDate: null, daysCompleted: 0, graceUsed: false, lastPaidDate: null, prevDefaulted: false };
      } else {
        saved.loan = { ...saved.loan, daysCompleted: newDays, lastPaidDate: saved.todayDate };
      }
    }
    // Egg availability is derived from the live vault balance at render time,
    // so there is nothing to unlock here. A stored 'available' flag would go
    // stale the moment the vault was spent on a milestone.
    if (saved.egg?.status === 'available') saved.egg = { ...saved.egg, status: 'waiting' };
    // Credit debt trap if today's steps already meet the daily target
    if (saved.debtTrap?.status === 'active' && saved.todaySteps >= saved.debtTrap.dailyTarget && saved.debtTrap.lastPaidDate !== saved.todayDate) {
      const newDays = (saved.debtTrap.daysCompleted || 0) + 1;
      const totalRequired = saved.debtTrap.duration + Math.ceil(saved.debtTrap.daysCompounded || 0);
      if (newDays >= totalRequired) {
        saved.pokemon = (saved.pokemon || []).map(p => {
          if (p.uid === saved.debtTrap.collateralUid) return { ...p, isDTCollateral: false };
          if (p.uid === saved.debtTrap.legendaryCompanionUid) return { ...p, isDTLoan: false };
          return p;
        });
        saved.debtTrap = generateDebtTrap(saved.debtTrap.index + 1, saved.debtTrap.defaultCount);
      } else {
        saved.debtTrap = { ...saved.debtTrap, daysCompleted: newDays, lastPaidDate: saved.todayDate };
      }
    }

    return saved;
  } catch {
    return null;
  }
}

// Returns false when the write failed, so the caller can tell the user rather
// than letting the app run happily on state that is never reaching disk.
function saveState(state) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

function tierGlow(tier) {
  const glows = {
    common: 'radial-gradient(ellipse at center, rgba(106,176,76,0.25) 0%, transparent 70%)',
    rare: 'radial-gradient(ellipse at center, rgba(74,144,217,0.25) 0%, transparent 70%)',
    epic: 'radial-gradient(ellipse at center, rgba(155,89,182,0.25) 0%, transparent 70%)',
    legendary: 'radial-gradient(ellipse at center, rgba(241,196,15,0.3) 0%, transparent 70%)',
  };
  return glows[tier] || glows.common;
}

// ─── Type badge ──────────────────────────────────────────────────────────

function TypeBadge({ type }) {
  const bg = TYPE_COLORS[type] || '#888';
  return (
    <span className="pw-type-badge" style={{ background: bg }}>
      {type}
    </span>
  );
}

// ─── Pokémon Detail Popup ─────────────────────────────────────────────────

function PokemonDetailPopup({ pokemon, allPokemon, vault, buddy, freeEvos, onClose, onEvolve, onSetBuddy, evolving }) {
  const ownedCount = allPokemon.filter(p => p.dexId === pokemon.dexId).length;
  const timesEvolved = pokemon.timesEvolved || 0;
  const isEvolving = evolving === pokemon.uid;
  const [evoInfo, setEvoInfo] = useState(undefined); // undefined=loading, else {next, hasPreEvo}

  useEffect(() => {
    setEvoInfo(undefined);
    fetchEvoInfo(pokemon.dexId).then(setEvoInfo).catch(() => setEvoInfo({ next: null, hasPreEvo: null }));
  }, [pokemon.dexId]);

  const nextEvoId = evoInfo === undefined ? undefined : evoInfo.next;
  // the chain decides the price, so a rare pulled mid-chain pays the 100k step
  const evolveCost = evolveCostFor(evoInfo ? { ...pokemon, hasPreEvo: evoInfo.hasPreEvo ?? pokemon.hasPreEvo } : pokemon);

  const canEvolveMore = timesEvolved < 2 && nextEvoId !== null;

  return (
    <div className="pw-popup-overlay" onClick={onClose}>
      <div className="pw-popup-modal" onClick={e => e.stopPropagation()}>
        {pokemon.sprite && (
          <img src={pokemon.sprite} alt={pokemon.name} className="pw-popup-sprite" />
        )}
        <div className="pw-popup-name">{pokemon.name}</div>
        <div className="pw-popup-types">
          {pokemon.types.map(t => <TypeBadge key={t} type={t} />)}
        </div>
        <div className="pw-popup-meta">
          Owned ×{ownedCount} · #{pokemon.dexId}
        </div>
        <div className="pw-popup-meta">
          Pack: {pokemon.packTier} · {fmtDMY(pokemon.caughtDate)}
        </div>

        {/* Evolution */}
        <div className="pw-popup-evolve">
          {nextEvoId === undefined ? (
            <div className="pw-evolve-max">Checking evolution…</div>
          ) : canEvolveMore ? (
            <>
              <div className="pw-popup-evolve-label">
                Evolve · {fmtFull(evolveCost)} vault steps
                {freeEvos > 0 && <span className="pw-evolve-or">or use a free evolution</span>}
              </div>
              <div className="pw-evolve-row">
                <button
                  className="pw-evolve-btn"
                  onClick={() => onEvolve(pokemon.uid)}
                  disabled={vault < evolveCost || isEvolving}
                >
                  {isEvolving ? 'Evolving…' : `✨ ${fmtNum(evolveCost)} steps`}
                </button>
                {freeEvos > 0 && (
                  <button
                    className="pw-evolve-btn pw-evolve-free"
                    onClick={() => onEvolve(pokemon.uid, true)}
                    disabled={isEvolving}
                  >
                    {isEvolving ? 'Evolving…' : `🎟 Free · ${freeEvos}`}
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="pw-evolve-max">
              {nextEvoId === null && timesEvolved === 0 ? 'Does Not Evolve' : 'Max Evolution'}
            </div>
          )}
        </div>

        <div className="pw-popup-action-row">
          {/* Same rule as the buddy picker: a fully evolved Pokémon banks steps
              it can never spend, so it cannot be made buddy. Removing one that
              already is stays allowed — otherwise maxing out would trap it.
              Until the evolution check answers we do not know which case this
              is, so the button waits rather than offering something it may
              have to take back. */}
          {buddy === pokemon.uid ? (
            <button
              className="pw-popup-buddy-btn active"
              onClick={() => { onSetBuddy(pokemon.uid); onClose(); }}
            >
              👑 Remove Buddy
            </button>
          ) : nextEvoId === undefined ? (
            <button className="pw-popup-buddy-btn" disabled>
              Checking evolution…
            </button>
          ) : !canEvolveMore ? (
            <div className="pw-popup-buddy-no">Max evolution — can't be a buddy</div>
          ) : (
            <button
              className="pw-popup-buddy-btn"
              onClick={() => { onSetBuddy(pokemon.uid); onClose(); }}
            >
              🤝 Set as Buddy
            </button>
          )}
        </div>

        <button className="pw-popup-close-btn" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

// ─── Pokédex Popup ────────────────────────────────────────────────────────

const POKEDEX_TOTAL = 1010;

const POKEDEX_REGIONS = [
  { name: 'All',    min: 1,   max: 1010 },
  { name: 'Kanto',  min: 1,   max: 151  },
  { name: 'Johto',  min: 152, max: 251  },
  { name: 'Hoenn',  min: 252, max: 386  },
  { name: 'Sinnoh', min: 387, max: 493  },
  { name: 'Unova',  min: 494, max: 649  },
  { name: 'Kalos',  min: 650, max: 721  },
  { name: 'Alola',  min: 722, max: 809  },
  { name: 'Galar',  min: 810, max: 905  },
  { name: 'Paldea', min: 906, max: 1010 },
];

const POKEDEX_TIER_META = {
  legendary: { label: 'Legendary', color: '#d97706' },
  epic:      { label: 'Epic',      color: '#7c3aed' },
  rare:      { label: 'Rare',      color: '#2B50A1' },
  common:    { label: 'Common',    color: '#3d9e42' },
};

// Module-level cache so the name list is fetched at most once per page load
let pokedexNameCache = null;    // { [dexId]: name }
let pokedexNamePromise = null;  // in-flight request, shared by all callers

function loadPokedexNames() {
  if (pokedexNameCache) return Promise.resolve(pokedexNameCache);
  if (pokedexNamePromise) return pokedexNamePromise;
  pokedexNamePromise = fetch(`https://pokeapi.co/api/v2/pokemon?limit=${POKEDEX_TOTAL}`)
    .then(r => r.json())
    .then(data => {
      // results are returned in dex order — index i corresponds to dexId i+1
      const map = {};
      (data.results || []).forEach((entry, i) => { map[i + 1] = entry.name; });
      pokedexNameCache = map;
      return map;
    })
    .catch(() => {
      pokedexNamePromise = null; // allow a retry on the next call
      return {};
    });
  return pokedexNamePromise;
}

// ─── Evolutions, with both forms shown ────────────────────────────────────
// The log stores names, not dex numbers, so the Pokédex name map is inverted
// to recover a sprite for each side. An entry whose name cannot be resolved
// still renders — the text is the record, the sprite is decoration.
function EvolutionsPopup({ log, onClose }) {
  const [names, setNames] = useState(pokedexNameCache);
  useEffect(() => {
    let cancelled = false;
    loadPokedexNames().then(map => { if (!cancelled) setNames(map); });
    return () => { cancelled = true; };
  }, []);

  const byName = {};
  Object.entries(names || {}).forEach(([id, n]) => { byName[n.toLowerCase()] = Number(id); });
  const spriteFor = n => {
    const id = byName[String(n || '').toLowerCase()];
    return id ? pokemonSpriteUrl(id) : null;
  };

  return (
    <div className="pw-popup-overlay" onClick={onClose}>
      <div className="evo-modal" onClick={e => e.stopPropagation()}>
        <div className="evo-header">
          <span className="evo-title">Evolutions</span>
          <span className="evo-count">{log.length}</span>
          <button className="evo-close" onClick={onClose}>✕</button>
        </div>
        {log.length === 0 ? (
          <div className="sh-empty">Nothing has evolved yet.</div>
        ) : (
          <div className="evo-list">
            {log.map((e, i) => {
              const fromSprite = spriteFor(e.from);
              const toSprite = spriteFor(e.to);
              const hatched = e.method === 'egg';
              return (
                <div className="evo-row" key={i}>
                  <span className="evo-side">
                    {hatched
                      ? <span className="evo-egg">🥚</span>
                      : fromSprite && <img src={fromSprite} alt="" loading="lazy" />}
                    <span className="evo-name">{hatched ? 'Egg' : e.from}</span>
                  </span>
                  <span className="evo-arrow">→</span>
                  <span className="evo-side">
                    {toSprite && <img src={toSprite} alt="" loading="lazy" />}
                    <span className="evo-name evo-name-to">{e.to}</span>
                  </span>
                  <span className="evo-date">{fmtDMY(e.date)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function PokedexPopup({ caughtDex, tierByDexId, onClose }) {
  const [names, setNames] = useState(pokedexNameCache);
  const [region, setRegion] = useState('All');
  const [showCaughtOnly, setShowCaughtOnly] = useState(false);

  useEffect(() => {
    if (pokedexNameCache) return;
    let cancelled = false;
    loadPokedexNames().then(map => { if (!cancelled) setNames(map); });
    return () => { cancelled = true; };
  }, []);

  const activeRegion = POKEDEX_REGIONS.find(r => r.name === region) || POKEDEX_REGIONS[0];
  const caughtInRegion = [...caughtDex].filter(id => id >= activeRegion.min && id <= activeRegion.max).length;
  const regionTotal = activeRegion.max - activeRegion.min + 1;

  const rows = [];
  for (let id = activeRegion.min; id <= activeRegion.max; id++) {
    const isCaught = caughtDex.has(id);
    if (showCaughtOnly && !isCaught) continue;
    rows.push({ id, isCaught, tier: tierByDexId.get(id) || null });
  }

  return (
    <div className="pw-popup-overlay" onClick={onClose}>
      <div className="pdx-modal" onClick={e => e.stopPropagation()}>
        <div className="pdx-header">
          <div className="pdx-header-main">
            <span className="pdx-title">Pokédex</span>
            <span className="pdx-count">{caughtDex.size}<span className="pdx-count-total">/{POKEDEX_TOTAL}</span></span>
          </div>
          <button className="pdx-close" onClick={onClose}>✕</button>
        </div>

        <div className="pdx-regions">
          {POKEDEX_REGIONS.map(r => (
            <button
              key={r.name}
              className={`pdx-region-btn${region === r.name ? ' pdx-region-active' : ''}`}
              onClick={() => setRegion(r.name)}
            >
              {r.name}
            </button>
          ))}
        </div>

        <div className="pdx-subbar">
          <span className="pdx-subbar-count">{caughtInRegion} / {regionTotal} in {activeRegion.name}</span>
          <button
            className={`pdx-filter-btn${showCaughtOnly ? ' pdx-filter-active' : ''}`}
            onClick={() => setShowCaughtOnly(v => !v)}
          >
            {showCaughtOnly ? '✓ Caught only' : 'Caught only'}
          </button>
        </div>

        <div className="pdx-list">
          {names === null ? (
            <div className="pdx-loading">Loading Pokédex…</div>
          ) : rows.length === 0 ? (
            <div className="pdx-loading">Nothing caught in {activeRegion.name} yet.</div>
          ) : rows.map(({ id, isCaught, tier }) => {
            const meta = tier ? POKEDEX_TIER_META[tier] : null;
            return (
              <div key={id} className={`pdx-row${isCaught ? '' : ' pdx-row-unknown'}`}>
                <span className="pdx-num">#{String(id).padStart(3, '0')}</span>
                <span className="pdx-sprite-wrap">
                  <img
                    src={pokemonSpriteUrl(id)}
                    alt={isCaught ? (names[id] || '') : 'Unknown'}
                    className={`pdx-sprite${isCaught ? '' : ' pdx-sprite-shadow'}`}
                    loading="lazy"
                  />
                </span>
                <span className="pdx-name">
                  {isCaught ? (names[id] || '—') : '----------'}
                </span>
                {meta && (
                  <span className="pdx-tier" style={{ color: meta.color, borderColor: meta.color }}>
                    {meta.label}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ─── Rameez: one day's full entry ─────────────────────────────────────────

function RameezDayPopup({ date, dayNo, values, logged, onEdit, onClose }) {
  const filled = RAMEEZ_FIELDS.filter(f => {
    const v = values[f.key];
    return v !== undefined && v !== null && v !== '';
  }).length;

  return (
    <div className="pw-popup-overlay" onClick={onClose}>
      <div className="rzd-modal" onClick={e => e.stopPropagation()}>
        <div className="rzd-header">
          <div className="rzd-head-main">
            <span className="rzd-day">{dayNo ? `Day ${dayNo}` : 'Pre-start'}</span>
            <span className="rzd-date">{date}</span>
          </div>
          <button className="rzd-close" onClick={onClose}>✕</button>
        </div>

        <div className="rzd-sub">
          {logged
            ? `${filled} of ${RAMEEZ_FIELDS.length} parameters recorded`
            : 'Nothing recorded for this day'}
        </div>

        <div className="rzd-body">
          {RAMEEZ_FIELDS.map(f => {
            const v = values[f.key];
            const has = v !== undefined && v !== null && v !== '';
            return (
              <div className={`rzd-row${has ? '' : ' rzd-row-blank'}`} key={f.key}>
                <span className="rzd-param">{f.label}</span>
                <span className="rzd-value">
                  {has ? String(v) : '—'}
                  {has && f.record && !['Poor / Average / Good', 'Regularity and any concerns',
                                        'Anything worth flagging', 'As recommended', 'workout, work...',
                                        'Scale of 1–10'].includes(f.record)
                    ? <em className="rzd-unit"> {f.record}</em> : null}
                </span>
              </div>
            );
          })}
        </div>

        <button className="rzd-edit" onClick={onEdit}>
          {logged ? 'Edit this day' : 'Fill in this day'}
        </button>
      </div>
    </div>
  );
}

// ─── Overall stats ────────────────────────────────────────────────────────
// Every entry is derived from data already in the save, so a stat is right
// the moment a day is logged and self-corrects if a past day is edited.
// Six can be shown at once — the home page has six boxes.

const HOME_STATS_MAX = 6;
const HOME_STATS_DEFAULT = ['totalWalked', 'bestDay', 'streak8k', 'streak10k', 'monthlySteps', 'distance'];

const shortDate = d => {
  if (!d) return '';
  const [y, m, day] = d.split('-');
  return `${Number(day)} ${MONTH_NAMES[Number(m) - 1].slice(0, 3)} ${y}`;
};

// stepHistory with today folded in — today does not land in history until midnight
function statsContext(state) {
  const today = todayString();
  const steps = [...(state.stepHistory || []).filter(e => e.date !== today)];
  if (state.todaySteps) steps.push({ date: today, steps: state.todaySteps });
  steps.sort((a, b) => (a.date < b.date ? -1 : 1));

  const byMonth = {};
  steps.forEach(e => { const m = e.date.slice(0, 7); byMonth[m] = (byMonth[m] || 0) + e.steps; });

  const water = [...(state.water?.history || [])];
  if (state.water?.todayDate === today && state.water.todayMl) {
    const rest = water.filter(e => e.date !== today);
    rest.push({ date: today, ml: state.water.todayMl });
    water.length = 0; water.push(...rest);
  }
  const cal = [...(state.calories?.history || [])];
  if (state.calories?.todayDate === today && state.calories.consumed) {
    const rest = cal.filter(e => e.date !== today);
    rest.push({ date: today, consumed: state.calories.consumed, burnt: state.calories.burnt || 0 });
    cal.length = 0; cal.push(...rest);
  }
  // Rameez values come off text inputs, so they are strings: "9" would sort
  // above "10" untouched. Coerce once here and drop anything unparseable.
  const rlog = state.rameez?.log || {};
  const rz = key => Object.keys(rlog).sort()
    .map(date => ({ date, n: Number(rlog[date]?.[key]) }))
    .filter(e => Number.isFinite(e.n));
  const rzTime = key => Object.keys(rlog).sort()
    .map(date => ({ date, t: rlog[date]?.[key] }))
    .filter(e => /^\d{1,2}:\d{2}$/.test(e.t || ''))
    .map(e => ({ ...e, mins: Number(e.t.split(':')[0]) * 60 + Number(e.t.split(':')[1]) }));

  return {
    state, today, steps, byMonth,
    weight: [...(state.weight?.history || [])].sort((a, b) => (a.date < b.date ? -1 : 1)),
    water, cal, rz, rzTime,
  };
}

const pickBy = (arr, val, cmp) => arr.reduce((best, e) =>
  (best === null || cmp(val(e), val(best)) ? e : best), null);
const maxBy = (arr, val) => pickBy(arr, val, (a, b) => a > b);
const minBy = (arr, val) => pickBy(arr, val, (a, b) => a < b);
const mean = (arr, val) => (arr.length ? arr.reduce((s, e) => s + val(e), 0) / arr.length : null);

// Best or worst run of `days` consecutive calendar days. Windows with a gap in
// them are skipped rather than silently counted short.
function bestWindow(steps, days, wantMax) {
  const map = {};
  steps.forEach(e => { map[e.date] = e.steps; });
  let best = null;
  for (const e of steps) {
    let sum = 0, whole = true;
    for (let i = 0; i < days; i++) {
      const d = addDays(e.date, i);
      if (map[d] === undefined) { whole = false; break; }
      sum += map[d];
    }
    if (!whole) continue;
    if (best === null || (wantMax ? sum > best.sum : sum < best.sum)) {
      best = { sum, start: e.date, end: addDays(e.date, days - 1) };
    }
  }
  return best;
}

// 10k days per month, so the best and worst month for big days can be named.
function tenKByMonth(steps) {
  const by = {};
  steps.forEach(e => {
    const m = e.date.slice(0, 7);
    by[m] = (by[m] || 0) + (e.steps >= 10000 ? 1 : 0);
  });
  return by;
}

// Largest fall or rise between two consecutive weigh-ins.
function weightSwing(weight, wantDrop) {
  let best = null;
  for (let i = 1; i < weight.length; i++) {
    const d = weight[i].kg - weight[i - 1].kg;
    if (wantDrop ? d >= 0 : d <= 0) continue;
    if (best === null || Math.abs(d) > Math.abs(best.d)) best = { d, from: weight[i - 1], to: weight[i] };
  }
  return best;
}

// Average steps by day of the week, so the best and worst day can be named.
const DOW_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function dowAverages(steps) {
  const sum = Array(7).fill(0), n = Array(7).fill(0);
  steps.forEach(e => {
    // midday avoids the UTC shift that would move a date to the day before
    const d = new Date(`${e.date}T12:00:00`).getDay();
    sum[d] += e.steps; n[d]++;
  });
  let best = null, worst = null;
  for (let d = 0; d < 7; d++) {
    if (!n[d]) continue;
    const avg = sum[d] / n[d];
    if (!best || avg > best.avg) best = { avg, name: DOW_NAMES[d] };
    if (!worst || avg < worst.avg) worst = { avg, name: DOW_NAMES[d] };
  }
  return { best, worst };
}

// Longest run of days *below* `min` — the mirror of bestRun.
function worstRun(steps, min) {
  let run = 0, best = 0, ended = null, prev = null;
  steps.forEach(e => {
    const consecutive = prev && daysBetween(prev, e.date) === 1;
    run = e.steps < min ? (consecutive && run ? run + 1 : 1) : 0;
    if (run > best) { best = run; ended = e.date; }
    prev = e.date;
  });
  return { days: best, ended };
}

// Longest run of days inside a quota challenge's allowance.
function cleanRun(c, key) {
  const cfg = QUOTA_CHALLENGES[key];
  const log = c.state[key]?.log || {};
  const dates = Object.keys(log).sort();
  if (!dates.length) return null;
  let run = 0, best = 0, ended = null, prev = null;
  dates.forEach(d => {
    const consecutive = prev && daysBetween(prev, d) === 1;
    run = Number(log[d]) <= cfg.quota ? (consecutive && run ? run + 1 : 1) : 0;
    if (run > best) { best = run; ended = d; }
    prev = d;
  });
  return best ? { value: `${best}d`, sub: `clean, to ${shortDate(ended)}` } : null;
}

// Longest run of days clearing `min`, and the day it ended on.
function bestRun(steps, min) {
  let run = 0, best = 0, endedPrev = null, ended = null;
  let prev = null;
  steps.forEach(e => {
    const consecutive = prev && daysBetween(prev, e.date) === 1;
    run = e.steps >= min ? (consecutive && run ? run + 1 : 1) : 0;
    if (run > best) { best = run; ended = e.date; }
    prev = e.date;
  });
  return { days: best, ended };
}

const OVERALL_STATS = [
  // ── steps ──
  { id: 'totalWalked', group: 'Steps', label: 'Total Walked', get: c =>
      ({ value: fmtNum(c.state.totalStepsWalked || 0), sub: c.steps.length ? `since ${shortDate(c.steps[0].date)}` : '' }) },
  { id: 'bestDay', group: 'Steps', label: 'Highest Day',
    get: c => {
      const e = maxBy(c.steps, x => x.steps);
      return e && { value: fmtNum(e.steps), sub: shortDate(e.date) }; },
    // any stat with a `top` gets an info dot on its home box
    topTitle: 'Top 10 Days',
    top: c => [...c.steps].sort((a, b) => b.steps - a.steps).slice(0, 10)
      .map(e => ({ date: e.date, value: fmtFull(e.steps), note: e.steps >= 10000 ? '10K' : '' })) },
  { id: 'worstDay', group: 'Steps', label: 'Lowest Day', get: c => {
      const e = minBy(c.steps, x => x.steps);
      return e && { value: fmtNum(e.steps), sub: shortDate(e.date) }; } },
  { id: 'bestWeek', group: 'Steps', label: 'Best Week', get: c => {
      const w = bestWindow(c.steps, 7, true);
      return w && { value: fmtNum(w.sum), sub: `${shortDate(w.start)} – ${shortDate(w.end)}` }; } },
  { id: 'worstWeek', group: 'Steps', label: 'Lowest Week', get: c => {
      const w = bestWindow(c.steps, 7, false);
      return w && { value: fmtNum(w.sum), sub: `${shortDate(w.start)} – ${shortDate(w.end)}` }; } },
  { id: 'bestMonth', group: 'Steps', label: 'Best Month',
    get: c => {
      const ms = Object.keys(c.byMonth);
      if (!ms.length) return null;
      const m = ms.reduce((a, b) => (c.byMonth[b] > c.byMonth[a] ? b : a));
      return { value: fmtNum(c.byMonth[m]), sub: monthLabel(m) }; },
    topTitle: 'Top 5 Months',
    top: c => Object.keys(c.byMonth).sort((a, b) => c.byMonth[b] - c.byMonth[a]).slice(0, 5)
      .map(m => ({
        date: m,
        label: monthLabel(m),
        value: fmtFull(c.byMonth[m]),
        // the month in progress has days left to add, so its place is not final
        note: m === c.today.slice(0, 7) ? '*' : '',
        noteTitle: m === c.today.slice(0, 7) ? 'Current month — still running' : '',
        // a bare mark, not the green pill the 10K badge uses
        noteClass: 'tt-star',
      })) },
  { id: 'worstMonth', group: 'Steps', label: 'Lowest Month', get: c => {
      // the month in progress is always lowest, so it does not compete
      const ms = Object.keys(c.byMonth).filter(m => m !== c.today.slice(0, 7));
      if (!ms.length) return null;
      const m = ms.reduce((a, b) => (c.byMonth[b] < c.byMonth[a] ? b : a));
      return { value: fmtNum(c.byMonth[m]), sub: monthLabel(m) }; } },
  { id: 'avgDay', group: 'Steps', label: 'Avg / Day', get: c => {
      const m = mean(c.steps, x => x.steps);
      return m === null ? null : { value: fmtNum(Math.round(m)), sub: `over ${c.steps.length} days` }; } },
  { id: 'monthlySteps', group: 'Steps', label: 'Monthly Steps', get: c => {
      const m = c.today.slice(0, 7);
      return { value: fmtNum(c.byMonth[m] || 0), sub: monthLabel(m) }; } },
  { id: 'streak8k', group: 'Steps', label: '8K Streak', get: c =>
      ({ value: `${liveStreak(c.state.stepHistory, c.today, c.state.todaySteps, 8000)}d`, sub: 'current' }) },
  { id: 'streak10k', group: 'Steps', label: '10K Streak', get: c =>
      ({ value: `${liveStreak(c.state.stepHistory, c.today, c.state.todaySteps, 10000)}d`, sub: 'current' }) },
  { id: 'best10k', group: 'Steps', label: 'Longest 10K', get: c => {
      const r = bestRun(c.steps, 10000);
      return r.days ? { value: `${r.days}d`, sub: `ended ${shortDate(r.ended)}` } : null; } },
  { id: 'best8k', group: 'Steps', label: 'Longest 8K', get: c => {
      const r = bestRun(c.steps, 8000);
      return r.days ? { value: `${r.days}d`, sub: `ended ${shortDate(r.ended)}` } : null; } },
  { id: 'days10k', group: 'Steps', label: '10K Days', get: c => {
      const n = c.steps.filter(e => e.steps >= 10000).length;
      return { value: String(n), sub: `of ${c.steps.length} logged` }; } },
  { id: 'month10kHigh', group: 'Steps', label: 'Most 10K Days', get: c => {
      const by = tenKByMonth(c.steps);
      const ms = Object.keys(by);
      if (!ms.length) return null;
      const m = ms.reduce((a, b) => (by[b] > by[a] ? b : a));
      return by[m] ? { value: `${by[m]}`, sub: monthLabel(m) } : null; } },
  { id: 'month10kLow', group: 'Steps', label: 'Fewest 10K Days', get: c => {
      // the month in progress has not had its chance yet
      const by = tenKByMonth(c.steps);
      const ms = Object.keys(by).filter(m => m !== c.today.slice(0, 7));
      if (!ms.length) return null;
      const m = ms.reduce((a, b) => (by[b] < by[a] ? b : a));
      return { value: `${by[m]}`, sub: monthLabel(m) }; } },
  { id: 'daysLogged', group: 'Steps', label: 'Days Logged', get: c =>
      ({ value: String(c.steps.length), sub: c.steps.length ? `since ${shortDate(c.steps[0].date)}` : '' }) },
  { id: 'distance', group: 'Steps', label: 'Distance Covered', get: c =>
      ({ value: `${(c.state.totalDistanceCovered || 0).toFixed(1)}km`, sub: 'all time' }) },

  // ── weight ──
  { id: 'weightLow', group: 'Weight', label: 'Lowest Weight', get: c => {
      const e = minBy(c.weight, x => x.kg);
      return e && { value: `${e.kg.toFixed(1)}kg`, sub: shortDate(e.date) }; } },
  { id: 'weightHigh', group: 'Weight', label: 'Highest Weight', get: c => {
      const e = maxBy(c.weight, x => x.kg);
      return e && { value: `${e.kg.toFixed(1)}kg`, sub: shortDate(e.date) }; } },
  { id: 'weightAvg', group: 'Weight', label: 'Avg Weight', get: c => {
      const m = mean(c.weight, x => x.kg);
      return m === null ? null : { value: `${m.toFixed(1)}kg`, sub: `over ${c.weight.length} readings` }; } },
  { id: 'weightNow', group: 'Weight', label: 'Current Weight', get: c => {
      const e = c.weight[c.weight.length - 1];
      return e && { value: `${e.kg.toFixed(1)}kg`, sub: shortDate(e.date) }; } },
  { id: 'weightNet', group: 'Weight', label: 'Net Weight', get: c => {
      if (c.weight.length < 2) return null;
      const a = c.weight[0], b = c.weight[c.weight.length - 1];
      const d = b.kg - a.kg;
      return { value: `${d > 0 ? '+' : d < 0 ? '−' : ''}${Math.abs(d).toFixed(1)}kg`,
               sub: `since ${shortDate(a.date)}`, tone: d <= 0 ? 'good' : 'bad' }; } },

  { id: 'weightDrop', group: 'Weight', label: 'Biggest Drop', get: c => {
      const w = weightSwing(c.weight, true);
      return w && { value: `−${Math.abs(w.d).toFixed(1)}kg`, sub: shortDate(w.to.date), tone: 'good' }; } },
  { id: 'weightGain', group: 'Weight', label: 'Biggest Gain', get: c => {
      const w = weightSwing(c.weight, false);
      return w && { value: `+${w.d.toFixed(1)}kg`, sub: shortDate(w.to.date), tone: 'bad' }; } },

  // ── water ──
  { id: 'waterBest', group: 'Water', label: 'Most Water', get: c => {
      const e = maxBy(c.water, x => x.ml);
      return e && { value: `${(e.ml / 1000).toFixed(1)}L`, sub: shortDate(e.date) }; } },
  { id: 'waterLow', group: 'Water', label: 'Least Water', get: c => {
      const e = minBy(c.water.filter(x => (x.ml || 0) > 0), x => x.ml);
      return e && { value: `${(e.ml / 1000).toFixed(1)}L`, sub: shortDate(e.date) }; } },
  { id: 'waterMonth', group: 'Water', label: 'Best Water Month', get: c => {
      const by = {};
      c.water.forEach(e => { const m = e.date.slice(0, 7); by[m] = (by[m] || 0) + (e.ml || 0); });
      const ms = Object.keys(by);
      if (!ms.length) return null;
      const m = ms.reduce((a, b) => (by[b] > by[a] ? b : a));
      return { value: `${(by[m] / 1000).toFixed(1)}L`, sub: monthLabel(m) }; } },
  { id: 'waterAvg', group: 'Water', label: 'Avg Water', get: c => {
      const m = mean(c.water, x => x.ml);
      return m === null ? null : { value: `${(m / 1000).toFixed(1)}L`, sub: `over ${c.water.length} days` }; } },

  // ── calories ──
  { id: 'calHigh', group: 'Calories', label: 'Most Calories', get: c => {
      const e = maxBy(c.cal, x => x.consumed || 0);
      return e && { value: fmtNum(e.consumed || 0), sub: shortDate(e.date) }; } },
  { id: 'calLow', group: 'Calories', label: 'Fewest Calories', get: c => {
      const e = minBy(c.cal.filter(x => (x.consumed || 0) > 0), x => x.consumed);
      return e && { value: fmtNum(e.consumed), sub: shortDate(e.date) }; } },
  { id: 'burntHigh', group: 'Calories', label: 'Most Burnt', get: c => {
      const e = maxBy(c.cal.filter(x => (x.burnt || 0) > 0), x => x.burnt);
      return e && { value: fmtNum(e.burnt), sub: shortDate(e.date) }; } },
  { id: 'calAvg', group: 'Calories', label: 'Avg Calories', get: c => {
      const list = c.cal.filter(x => (x.consumed || 0) > 0);
      const m = mean(list, x => x.consumed);
      return m === null ? null : { value: fmtNum(Math.round(m)), sub: `over ${list.length} days` }; } },

  // ── steps: the rest of the highs and lows ──
  { id: 'best30', group: 'Steps', label: 'Best 30 Days', get: c => {
      const w = bestWindow(c.steps, 30, true);
      return w && { value: fmtNum(w.sum), sub: `${shortDate(w.start)} – ${shortDate(w.end)}` }; } },
  { id: 'strongDow', group: 'Steps', label: 'Strongest Day', get: c => {
      const d = dowAverages(c.steps);
      return d.best && { value: fmtNum(Math.round(d.best.avg)), sub: `${d.best.name}s on average` }; } },
  { id: 'weakDow', group: 'Steps', label: 'Weakest Day', get: c => {
      const d = dowAverages(c.steps);
      return d.worst && { value: fmtNum(Math.round(d.worst.avg)), sub: `${d.worst.name}s on average` }; } },
  { id: 'slump', group: 'Steps', label: 'Longest Slump', get: c => {
      const r = worstRun(c.steps, 8000);
      return r.days ? { value: `${r.days}d`, sub: `under 8K, to ${shortDate(r.ended)}`, tone: 'bad' } : null; } },
  { id: 'gap', group: 'Steps', label: 'Longest Gap', get: c => {
      let best = 0, ended = null;
      for (let i = 1; i < c.steps.length; i++) {
        const g = daysBetween(c.steps[i - 1].date, c.steps[i].date) - 1;
        if (g > best) { best = g; ended = c.steps[i].date; }
      }
      return best ? { value: `${best}d`, sub: `unlogged, to ${shortDate(ended)}`, tone: 'bad' } : null; } },
  { id: 'sinceBest', group: 'Steps', label: 'Since Best Day', get: c => {
      const e = maxBy(c.steps, x => x.steps);
      return e && { value: `${daysBetween(e.date, c.today)}d`, sub: `best was ${shortDate(e.date)}` }; } },
  { id: 'days15k', group: 'Steps', label: '15K Days', get: c => {
      const n = c.steps.filter(e => e.steps >= 15000).length;
      return { value: String(n), sub: `of ${c.steps.length} logged` }; } },
  { id: 'days20k', group: 'Steps', label: '20K Days', get: c => {
      const n = c.steps.filter(e => e.steps >= 20000).length;
      return { value: String(n), sub: `of ${c.steps.length} logged` }; } },
  { id: 'bestJump', group: 'Steps', label: 'Biggest Jump', get: c => {
      const ms = Object.keys(c.byMonth).sort();
      let best = null;
      for (let i = 1; i < ms.length; i++) {
        const d = c.byMonth[ms[i]] - c.byMonth[ms[i - 1]];
        if (best === null || d > best.d) best = { d, m: ms[i] };
      }
      return best && best.d > 0 ? { value: `+${fmtNum(best.d)}`, sub: `into ${monthLabel(best.m)}`, tone: 'good' } : null; } },
  { id: 'projected', group: 'Steps', label: 'Month Projection', get: c => {
      const m = c.today.slice(0, 7);
      const dayNo = Number(c.today.slice(8, 10));
      const total = c.byMonth[m] || 0;
      if (!total) return null;
      const days = monthDayCount(m);
      return { value: fmtNum(Math.round((total / dayNo) * days)), sub: `at this pace, ${monthLabel(m)}` }; } },

  // ── weight ──
  { id: 'weightRange', group: 'Weight', label: 'Weight Range', get: c => {
      if (c.weight.length < 2) return null;
      const hi = maxBy(c.weight, x => x.kg), lo = minBy(c.weight, x => x.kg);
      return { value: `${(hi.kg - lo.kg).toFixed(1)}kg`, sub: `${lo.kg.toFixed(1)} – ${hi.kg.toFixed(1)}` }; } },
  { id: 'weightRate', group: 'Weight', label: 'Loss Rate', get: c => {
      if (c.weight.length < 2) return null;
      const a = c.weight[0], b = c.weight[c.weight.length - 1];
      const days = daysBetween(a.date, b.date);
      if (!days) return null;
      const perWeek = ((b.kg - a.kg) / days) * 7;
      return { value: `${perWeek > 0 ? '+' : '−'}${Math.abs(perWeek).toFixed(2)}kg`, sub: 'per week',
               tone: perWeek <= 0 ? 'good' : 'bad' }; } },
  { id: 'weightRun', group: 'Weight', label: 'Losing Streak', get: c => {
      let run = 0, best = 0, ended = null;
      for (let i = 1; i < c.weight.length; i++) {
        if (c.weight[i].kg < c.weight[i - 1].kg) { run++; if (run > best) { best = run; ended = c.weight[i].date; } }
        else run = 0;
      }
      return best ? { value: `${best}`, sub: `weigh-ins down, to ${shortDate(ended)}`, tone: 'good' } : null; } },
  { id: 'sinceLow', group: 'Weight', label: 'Since Lowest', get: c => {
      const e = minBy(c.weight, x => x.kg);
      return e && { value: `${daysBetween(e.date, c.today)}d`, sub: `lowest was ${shortDate(e.date)}` }; } },
  { id: 'weightMonth', group: 'Weight', label: 'Lightest Month', get: c => {
      const by = {};
      c.weight.forEach(e => { const m = e.date.slice(0, 7); (by[m] = by[m] || []).push(e.kg); });
      const ms = Object.keys(by);
      if (!ms.length) return null;
      const avg = m => by[m].reduce((s, k) => s + k, 0) / by[m].length;
      const m = ms.reduce((a, b) => (avg(b) < avg(a) ? b : a));
      return { value: `${avg(m).toFixed(1)}kg`, sub: monthLabel(m) }; } },

  // ── water ──
  { id: 'waterGoalDays', group: 'Water', label: 'Goal Days', get: c => {
      const n = c.water.filter(e => (e.ml || 0) >= WATER_GOAL_ML).length;
      return { value: String(n), sub: `hit ${(WATER_GOAL_ML / 1000).toFixed(1)}L, of ${c.water.length}` }; } },
  { id: 'waterRun', group: 'Water', label: 'Best Water Run', get: c => {
      const r = bestRun(c.water.map(e => ({ date: e.date, steps: e.ml || 0 })), WATER_GOAL_ML);
      return r.days ? { value: `${r.days}d`, sub: `ended ${shortDate(r.ended)}` } : null; } },
  { id: 'waterTotal', group: 'Water', label: 'Total Water', get: c => {
      if (!c.water.length) return null;
      const l = c.water.reduce((s, e) => s + (e.ml || 0), 0) / 1000;
      return { value: `${l.toFixed(0)}L`, sub: `over ${c.water.length} days` }; } },

  // ── calories ──
  { id: 'calUnder', group: 'Calories', label: 'Under Target', get: c => {
      const list = c.cal.filter(x => (x.consumed || 0) > 0);
      if (!list.length) return null;
      const n = list.filter(x => (x.consumed || 0) - (x.burnt || 0) <= CAL_TARGET).length;
      return { value: String(n), sub: `net under ${fmtNum(CAL_TARGET)}, of ${list.length}` }; } },
  { id: 'calRun', group: 'Calories', label: 'Best Cal Run', get: c => {
      const list = c.cal.filter(x => (x.consumed || 0) > 0)
        .map(e => ({ date: e.date, steps: (e.consumed - (e.burnt || 0)) <= CAL_TARGET ? 1 : 0 }));
      const r = bestRun(list, 1);
      return r.days ? { value: `${r.days}d`, sub: `under target, to ${shortDate(r.ended)}` } : null; } },
  { id: 'calNetLow', group: 'Calories', label: 'Best Net Day', get: c => {
      const list = c.cal.filter(x => (x.consumed || 0) > 0);
      const e = minBy(list, x => x.consumed - (x.burnt || 0));
      return e && { value: fmtNum(e.consumed - (e.burnt || 0)), sub: shortDate(e.date) }; } },
  { id: 'burntTotal', group: 'Calories', label: 'Total Burnt', get: c => {
      const t = c.cal.reduce((s, e) => s + (e.burnt || 0), 0);
      return t ? { value: fmtNum(t), sub: `over ${c.cal.length} days` } : null; } },

  // ── sleep and how the body felt, straight out of the Rameez log ──
  { id: 'sleepMost', group: 'Sleep & Body', label: 'Most Sleep', get: c => {
      const e = maxBy(c.rz('sleepHours'), x => x.n);
      return e && { value: `${e.n}h`, sub: shortDate(e.date) }; } },
  { id: 'sleepLeast', group: 'Sleep & Body', label: 'Least Sleep', get: c => {
      const e = minBy(c.rz('sleepHours'), x => x.n);
      return e && { value: `${e.n}h`, sub: shortDate(e.date), tone: 'bad' }; } },
  { id: 'sleepAvg', group: 'Sleep & Body', label: 'Avg Sleep', get: c => {
      const l = c.rz('sleepHours'), m = mean(l, x => x.n);
      return m === null ? null : { value: `${m.toFixed(1)}h`, sub: `over ${l.length} nights` }; } },
  { id: 'sleepRun', group: 'Sleep & Body', label: '7h+ Run', get: c => {
      const r = bestRun(c.rz('sleepHours').map(e => ({ date: e.date, steps: e.n })), 7);
      return r.days ? { value: `${r.days}d`, sub: `ended ${shortDate(r.ended)}` } : null; } },
  { id: 'energyBest', group: 'Sleep & Body', label: 'Best Energy', get: c => {
      const e = maxBy(c.rz('energy'), x => x.n);
      return e && { value: `${e.n}/10`, sub: shortDate(e.date), tone: 'good' }; } },
  { id: 'energyWorst', group: 'Sleep & Body', label: 'Worst Energy', get: c => {
      const e = minBy(c.rz('energy'), x => x.n);
      return e && { value: `${e.n}/10`, sub: shortDate(e.date), tone: 'bad' }; } },
  { id: 'energyAvg', group: 'Sleep & Body', label: 'Avg Energy', get: c => {
      const l = c.rz('energy'), m = mean(l, x => x.n);
      return m === null ? null : { value: `${m.toFixed(1)}/10`, sub: `over ${l.length} days` }; } },
  { id: 'stressHigh', group: 'Sleep & Body', label: 'Worst Stress', get: c => {
      const e = maxBy(c.rz('stress'), x => x.n);
      return e && { value: `${e.n}/10`, sub: shortDate(e.date), tone: 'bad' }; } },
  { id: 'stressAvg', group: 'Sleep & Body', label: 'Avg Stress', get: c => {
      const l = c.rz('stress'), m = mean(l, x => x.n);
      return m === null ? null : { value: `${m.toFixed(1)}/10`, sub: `over ${l.length} days` }; } },
  { id: 'hungerAvg', group: 'Sleep & Body', label: 'Avg Hunger', get: c => {
      const l = c.rz('hunger'), m = mean(l, x => x.n);
      return m === null ? null : { value: `${m.toFixed(1)}/10`, sub: `over ${l.length} days` }; } },

  // ── food and training, also from the Rameez log ──
  { id: 'proteinHigh', group: 'Food & Training', label: 'Most Protein', get: c => {
      const e = maxBy(c.rz('protein'), x => x.n);
      return e && { value: `${e.n}g`, sub: shortDate(e.date) }; } },
  { id: 'proteinAvg', group: 'Food & Training', label: 'Avg Protein', get: c => {
      const l = c.rz('protein'), m = mean(l, x => x.n);
      return m === null ? null : { value: `${Math.round(m)}g`, sub: `over ${l.length} days` }; } },
  { id: 'exerciseHigh', group: 'Food & Training', label: 'Longest Workout', get: c => {
      const e = maxBy(c.rz('exerciseMins'), x => x.n);
      return e && { value: `${e.n}m`, sub: shortDate(e.date) }; } },
  { id: 'exerciseTotal', group: 'Food & Training', label: 'Total Exercise', get: c => {
      const l = c.rz('exerciseMins');
      if (!l.length) return null;
      const t = l.reduce((s, e) => s + e.n, 0);
      return { value: `${Math.floor(t / 60)}h ${t % 60}m`, sub: `over ${l.length} days` }; } },
  { id: 'fruitHigh', group: 'Food & Training', label: 'Most Fruit & Veg', get: c => {
      const e = maxBy(c.rz('fruitVeg'), x => x.n);
      return e && { value: `${e.n}`, sub: `servings, ${shortDate(e.date)}` }; } },
  { id: 'fruitAvg', group: 'Food & Training', label: 'Avg Fruit & Veg', get: c => {
      const l = c.rz('fruitVeg'), m = mean(l, x => x.n);
      return m === null ? null : { value: m.toFixed(1), sub: `servings over ${l.length} days` }; } },
  { id: 'mealsAvg', group: 'Food & Training', label: 'Avg Meals', get: c => {
      const l = c.rz('meals'), m = mean(l, x => x.n);
      return m === null ? null : { value: m.toFixed(1), sub: `a day over ${l.length} days` }; } },
  { id: 'dinnerLate', group: 'Food & Training', label: 'Latest Dinner', get: c => {
      const e = maxBy(c.rzTime('dinnerAt'), x => x.mins);
      return e && { value: e.t, sub: shortDate(e.date) }; } },
  { id: 'dinnerEarly', group: 'Food & Training', label: 'Earliest Dinner', get: c => {
      const e = minBy(c.rzTime('dinnerAt'), x => x.mins);
      return e && { value: e.t, sub: shortDate(e.date) }; } },
  { id: 'afreshDays', group: 'Food & Training', label: 'Afresh Days', get: c => {
      const log = c.state.rameez?.log || {};
      const n = Object.values(log).filter(e => e?.afresh !== undefined && e.afresh !== '').length;
      return n ? { value: String(n), sub: 'days recorded' } : null; } },
  { id: 'rameezDays', group: 'Food & Training', label: 'Days Tracked', get: c => {
      const n = Object.keys(c.state.rameez?.log || {}).length;
      return n ? { value: String(n), sub: `of ${RAMEEZ_DAYS} with Rameez` } : null; } },

  // ── challenges and the vault ──
  { id: 'vault', group: 'Challenges', label: 'Step Vault', get: c =>
      ({ value: fmtNum(c.state.stepVault || 0), sub: 'banked right now' }) },
  { id: 'collector', group: 'Challenges', label: 'Collector Level', get: c =>
      ({ value: String(c.state.collectorLevel || 1), sub: `${fmtNum(c.state.totalStepsWalked || 0)} walked` }) },
  { id: 'challengeWins', group: 'Challenges', label: 'Challenges Won', get: c => {
      const log = c.state.challengeLog || [];
      const n = log.filter(e => !/failed|broke|lost|defaulted/i.test(e.outcome || '')).length;
      return log.length ? { value: String(n), sub: `of ${log.length} logged`, tone: 'good' } : null; } },
  { id: 'challengeLosses', group: 'Challenges', label: 'Challenges Lost', get: c => {
      const log = c.state.challengeLog || [];
      const n = log.filter(e => /failed|broke|lost|defaulted/i.test(e.outcome || '')).length;
      return log.length ? { value: String(n), sub: `of ${log.length} logged`, tone: n ? 'bad' : 'good' } : null; } },
  { id: 'waterStreakNow', group: 'Challenges', label: 'Water Streak', get: c =>
      ({ value: `${c.state.water?.streak || 0}d`, sub: 'current' }) },
  { id: 'sweetsClean', group: 'Challenges', label: 'No Sweets Run', get: c => cleanRun(c, 'sweets') },
  { id: 'riceClean', group: 'Challenges', label: 'No Rice Run', get: c => cleanRun(c, 'rice') },
  { id: 'ganjiDays', group: 'Challenges', label: 'Ganji Days', get: c => {
      const n = c.state.ganji?.daysDone || 0;
      return n ? { value: String(n), sub: 'of 100' } : null; } },
  { id: 'acvDays', group: 'Challenges', label: 'ACV Days', get: c => {
      const n = c.state.acv?.daysDone || 0;
      return n ? { value: String(n), sub: 'of 100' } : null; } },
  { id: 'twoMealsDays', group: 'Challenges', label: '2 Meals Days', get: c => {
      const n = c.state.twoMeals?.daysDone || 0;
      return n ? { value: String(n), sub: 'of 100' } : null; } },
  { id: 'eatWindowDays', group: 'Challenges', label: 'Eating Window Days', get: c => {
      const n = c.state.eatWindow?.daysDone || 0;
      return n ? { value: String(n), sub: 'of 100' } : null; } },
  { id: 'janRuns', group: 'Challenges', label: '5K Runs Outside', get: c => {
      const n = (c.state.runChallenge?.log || []).length;
      return n ? { value: String(n), sub: `of ${RUN_NEED}` } : null; } },
];

const statById = id => OVERALL_STATS.find(s => s.id === id);

// ─── xlsx: freeze the header row ──────────────────────────────────────────
// xlsx-js-style has no pane support — it writes <sheetView workbookViewId="0"/>
// and silently drops ws['!freeze']. The file is a zip, so the one worksheet
// part is unpacked, given a <pane>, and repacked. Everything else is passed
// through byte for byte, in its original order.
function xlsxWithFrozenHeader(buf, rows = 1) {
  try {
    const files = unzipSync(new Uint8Array(buf));
    const key = Object.keys(files).find(k => /^xl\/worksheets\/sheet1\.xml$/.test(k));
    if (!key) return buf;
    const xml = strFromU8(files[key]);
    if (xml.includes('<pane ')) return buf;
    const top = `A${rows + 1}`;
    const pane = `<pane ySplit="${rows}" topLeftCell="${top}" activePane="bottomLeft" state="frozen"/>`
               + `<selection pane="bottomLeft" activeCell="${top}" sqref="${top}"/>`;
    const next = xml.replace(/<sheetView([^>]*?)\/>/, `<sheetView$1>${pane}</sheetView>`);
    if (next === xml) return buf;           // markup not as expected — ship it unpatched
    files[key] = strToU8(next);
    return zipSync(files);
  } catch {
    return buf;                             // a download without panes beats no download
  }
}

function downloadBlob(data, filename, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ─── The month badges ─────────────────────────────────────────────────────
// Nine grades for one calendar month. Each is judged on its own rule, which
// is why the cascade needs no special-casing: every day at 15K is also every
// day at 10K and 8K, and hands you 28-31 fifteens, so Diamond satisfies every
// badge beneath it. 15 days at 10K is likewise 15 days at 8K.
//
// Rewards are cumulative totals, not increments, so only the highest badge a
// month earns pays out — the ones below are already inside it. That also means
// a month cannot be graded until it ends, since a better badge may still land.
const BIG_DAY = 15000;

const MONTH_BADGES = {
  steel: {
    rank: 1, icon: '⚙️', title: 'Steel Month', min: 8000, need: 15,
    rule: '8,000 on fifteen days',
    grant: { common: 10, rare: 3, epic: 1 }, freeEvolutions: 0,
    label: '10 common + 3 rare + 1 epic',
  },
  bronze: {
    rank: 2, icon: '🥉', title: 'Bronze Month', min: 10000, need: 15,
    rule: '10,000 on fifteen days',
    grant: { common: 15, rare: 5, epic: 2 }, freeEvolutions: 1,
    label: '15 common + 5 rare + 2 epic + 1 free evolution',
  },
  silver: {
    rank: 3, icon: '🥈', title: 'Silver Month', min: 8000, everyDay: true,
    rule: '8,000 every single day',
    grant: { common: 20, rare: 10, epic: 5 }, freeEvolutions: 2,
    label: '20 common + 10 rare + 5 epic + 2 free evolutions',
  },
  shinySilver: {
    rank: 4, icon: '✨', title: 'Shiny Silver', min: 8000, everyDay: true, big: 5,
    rule: '8,000 every day, plus five 15K days',
    grant: { common: 35, rare: 15, epic: 7 }, freeEvolutions: 4,
    label: '35 common + 15 rare + 7 epic + 4 free evolutions',
  },
  superSilver: {
    rank: 5, icon: '💫', title: 'Super Shiny Silver', min: 8000, everyDay: true, big: 10,
    rule: '8,000 every day, plus ten 15K days',
    grant: { common: 45, rare: 20, epic: 9 }, freeEvolutions: 5,
    label: '45 common + 20 rare + 9 epic + 5 free evolutions',
  },
  golden: {
    rank: 6, icon: '🥇', title: 'Gold Month', min: 10000, everyDay: true,
    rule: '10,000 every single day',
    grant: { common: 50, rare: 25, epic: 12 }, freeEvolutions: 6,
    label: '50 common + 25 rare + 12 epic + 6 free evolutions',
  },
  shinyGold: {
    rank: 7, icon: '🌟', title: 'Shiny Gold', min: 10000, everyDay: true, big: 5,
    rule: '10,000 every day, plus five 15K days',
    grant: { common: 70, rare: 35, epic: 16 }, freeEvolutions: 9,
    label: '70 common + 35 rare + 16 epic + 9 free evolutions',
  },
  superGold: {
    rank: 8, icon: '⭐', title: 'Super Shiny Gold', min: 10000, everyDay: true, big: 10,
    rule: '10,000 every day, plus ten 15K days',
    grant: { common: 85, rare: 42, epic: 20 }, freeEvolutions: 12,
    label: '85 common + 42 rare + 20 epic + 12 free evolutions',
  },
  diamond: {
    rank: 9, icon: '💎', title: 'Diamond Month', min: 15000, everyDay: true,
    rule: '15,000 every single day',
    grant: { common: 120, rare: 60, epic: 30 }, freeEvolutions: 20,
    label: '120 common + 60 rare + 30 epic + 20 free evolutions',
  },
};

// Walks the month once and answers every badge's question. Today is never
// counted as a miss — it is still being walked — but counts the moment it
// crosses the bar.
function monthBadgeStatus(state, month, cfg, todayDate) {
  const byDay = {};
  (state.stepHistory || []).forEach(e => { if (e.date.startsWith(month)) byDay[e.date] = e.steps; });
  if (todayDate.startsWith(month) && state.todaySteps) byDay[todayDate] = state.todaySteps;

  const total = monthDayCount(month);
  const inProgress = todayDate.slice(0, 7) === month;
  const upTo = inProgress ? Number(todayDate.slice(8, 10)) : total;

  let clear = 0, big = 0, miss = null, lowest = null;
  for (let d = 1; d <= upTo; d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    const steps = byDay[date] || 0;
    const isToday = date === todayDate;
    if (steps >= cfg.min) clear++;
    else if (!isToday && !miss) miss = { date, steps };
    if (steps >= BIG_DAY) big++;
    if (!isToday && (!lowest || steps < lowest.steps)) lowest = { date, steps };
  }

  const bigOk = !cfg.big || big >= cfg.big;
  const bodyOk = cfg.everyDay ? (!miss && clear === total) : clear >= (cfg.need || total);
  // Days that could still be a 15K day. Today counts as one unless it has
  // already cleared 15K, in which case it is in `big` already.
  const todayBig = inProgress && (byDay[todayDate] || 0) >= BIG_DAY;
  const bigChances = inProgress ? (total - upTo) + (todayBig ? 0 : 1) : 0;
  // the shiny grades ride on an extra count of 15K days — once there are not
  // enough days left to reach it, the badge is gone for the month
  const bigAlive = bigOk || bigChances >= (cfg.big || 0) - big;
  return {
    month, total, clear, big, miss, lowest, inProgress, bigChances,
    goal: cfg.everyDay ? total : cfg.need,
    bigOk, bodyOk,
    // Both kinds land the moment they are met. An every-day badge needs every
    // day of the month clear, which cannot happen before the last day — so
    // waiting for the month to tick over only delayed a badge already earned.
    done: bodyOk && bigOk,
    alive: (cfg.everyDay ? !miss : true) && bigAlive,
  };
}

// Every month this badge cleared, newest first.
function badgeMonthsWon(state, cfg, todayDate) {
  const months = new Set();
  (state.stepHistory || []).forEach(e => { const m = e.date.slice(0, 7); if (m >= MONTH_BADGE_START) months.add(m); });
  if (todayDate.slice(0, 7) >= MONTH_BADGE_START) months.add(todayDate.slice(0, 7));
  return [...months].sort().reverse().filter(m => monthBadgeStatus(state, m, cfg, todayDate).done);
}

// What a month has already been paid, as the cumulative total of the best
// badge claimed in it. Rewards are totals, so claiming a higher badge later
// owes only the difference — claim as you climb without paying a base twice.
function paidSoFar(claimedKeys) {
  let best = null;
  (claimedKeys || []).forEach(k => {
    if (MONTH_BADGES[k] && (!best || MONTH_BADGES[k].rank > MONTH_BADGES[best].rank)) best = k;
  });
  const cfg = best ? MONTH_BADGES[best] : null;
  return {
    best,
    rank: cfg ? cfg.rank : 0,
    grant: cfg ? cfg.grant : {},
    freeEvolutions: cfg ? cfg.freeEvolutions : 0,
  };
}

// What is still owed for `key` given what the month has already paid.
function owedFor(key, claimedKeys) {
  const cfg = MONTH_BADGES[key];
  const paid = paidSoFar(claimedKeys);
  const grant = {};
  Object.entries(cfg.grant).forEach(([t, n]) => {
    const left = n - (paid.grant[t] || 0);
    if (left > 0) grant[t] = left;
  });
  return { grant, freeEvolutions: Math.max(0, cfg.freeEvolutions - paid.freeEvolutions) };
}

// The best badge a month earned, which is the only one that pays.
function topBadgeFor(state, month, todayDate) {
  let best = null;
  Object.entries(MONTH_BADGES).forEach(([key, cfg]) => {
    const st = monthBadgeStatus(state, month, cfg, todayDate);
    if (st.done && (!best || cfg.rank > MONTH_BADGES[best].rank)) best = key;
  });
  return best;
}

const MONTH_BADGE_START = '2026-12';

// ─── Monthly steps: cricket worm graph ────────────────────────────────────
// Overs become days, runs become cumulative steps, and the two innings are
// this month against the month it is measured against. A 10k day is marked
// on the line the way a wicket is marked on a cricket worm.

function monthDayCount(month) {
  return new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
}

// Day 0 at zero so the line starts at the origin, then one point per day —
// including days with nothing walked, which read as a flat stretch.
function cumulativeMonth(stepHistory, month, lastDay, extra) {
  const byDay = {};
  (stepHistory || []).forEach(e => {
    if (e.date.startsWith(month)) byDay[Number(e.date.slice(8, 10))] = e.steps;
  });
  if (extra) Object.assign(byDay, extra);
  const pts = [{ day: 0, total: 0, steps: 0 }];
  let run = 0;
  for (let d = 1; d <= lastDay; d++) {
    run += byDay[d] || 0;
    pts.push({ day: d, total: run, steps: byDay[d] || 0 });
  }
  return pts;
}

// Smallest round gridline step that keeps the axis under `maxTicks` lines.
// Taking peak/4 and rounding up overshot badly — a 274k month landed on a
// 100k step, which is three labels for the whole axis.
function axisStep(peak, maxTicks = 6) {
  const exp = Math.floor(Math.log10(Math.max(peak, 1)));
  for (let e = exp - 2; e <= exp + 1; e++) {
    for (const b of [1, 2, 2.5, 5, 10]) {
      const step = b * Math.pow(10, e);
      if (step > 0 && Math.ceil(peak / step) <= maxTicks) return step;
    }
  }
  return Math.max(peak, 1);
}

const WORM_CUR = '#17a2d1';   // this month — the innings still being played
const WORM_BASE = '#1a3a5c';  // the month being chased

function WormGraph({ month, baseMonth, target, targetMonth, stepHistory, todayDate, todaySteps, onClose }) {
  const [hover, setHover] = useState(null);

  const currentMonth = todayDate.slice(0, 7);
  const todayDay = Number(todayDate.slice(8, 10));

  // every month that has steps in it — the pool the picker draws from
  const totals = {};
  (stepHistory || []).forEach(e => {
    const m = e.date.slice(0, 7);
    totals[m] = (totals[m] || 0) + e.steps;
  });
  // the current month is always offered, even on the 1st with nothing walked —
  // otherwise the month you care about is missing from the picker
  totals[currentMonth] = (totals[currentMonth] || 0) + (todaySteps || 0);
  const allMonths = Object.keys(totals).sort().reverse();

  // opens on the challenge's own pairing, then either month can be re-picked
  const has = m => m && totals[m] !== undefined;
  const seedCur = has(month) ? month : allMonths[0];
  const seedBase = has(baseMonth) && baseMonth !== seedCur
    ? baseMonth
    : (allMonths.find(m => m !== seedCur) || null);
  const [curM, setCurM] = useState(seedCur);
  const [baseM, setBaseM] = useState(seedBase);

  const pickCur = m => {
    setHover(null);
    setCurM(m);
    // a month can't run against itself
    if (m === baseM) setBaseM(null);
  };
  const pickBase = m => { setHover(null); setBaseM(m || null); };

  // only spell out the year when the picker actually spans more than one
  const multiYear = new Set(allMonths.map(m => m.slice(0, 4))).size > 1;
  const shortLabel = m => new Date(m + '-02').toLocaleString('default', { month: 'short' })
    + (multiYear ? ` '${m.slice(2, 4)}` : '');

  const live = curM === currentMonth;

  // today never reaches stepHistory until midnight, so it is folded in here
  const curLast = live ? todayDay : monthDayCount(curM);
  const curPts = cumulativeMonth(stepHistory, curM, curLast,
    live && todaySteps ? { [todayDay]: todaySteps } : null);
  const basePts = baseM
    ? cumulativeMonth(stepHistory, baseM, monthDayCount(baseM))
    : [{ day: 0, total: 0, steps: 0 }];

  const curTotal = curPts[curPts.length - 1].total;
  const baseTotal = basePts[basePts.length - 1].total;
  const hasBase = !!baseM && baseTotal > 0;

  // the full runway of both months, so the days still to come stay visible
  const maxDay = Math.max(monthDayCount(curM), baseM ? monthDayCount(baseM) : 0);

  // the challenge target only means anything on the month it was set for
  const showTarget = target > 0 && curM === targetMonth;

  // A 10k marker is ~11.6 units across, so the plot has to give each day at
  // least that much x or a run of big days smears into one blob.
  const W = 460, H = 252;
  // padT clears the 'Steps' caption, which otherwise sits on the top tick label
  const padL = 42, padR = 14, padT = 22, padB = 38;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  // floor the axis so a month with nothing in it still draws a readable
  // scale instead of labelling the gridlines 0 and 1
  const peak = Math.max(curTotal, baseTotal, showTarget ? target : 0, 10000);
  const tickStep = axisStep(peak);
  const yMax = tickStep * Math.max(1, Math.ceil(peak / tickStep));

  const X = d => padL + (d / maxDay) * plotW;
  const Y = v => padT + plotH - (v / yMax) * plotH;
  const path = pts => pts.map(p => `${X(p.day).toFixed(1)},${Y(p.total).toFixed(1)}`).join(' ');

  const yTicks = [];
  for (let v = 0; v <= yMax + 1; v += tickStep) yTicks.push(v);
  const xTicks = [];
  for (let d = 5; d <= maxDay; d += 5) xTicks.push(d);

  const fmtK = v => v >= 1000 ? `${Math.round(v / 1000)}k` : String(v);

  // like-for-like: the base month at the same day of the month
  const baseAtDay = basePts[Math.min(curLast, basePts.length - 1)]?.total ?? 0;
  const gap = curTotal - baseAtDay;
  const ahead = gap >= 0;

  // Every day gets a dot. An ordinary day is a hollow ring; a 10k day is the
  // solid marker, so the big days still read at a glance the way wickets do.
  const dots = (pts, color, m, prefix) => pts.filter(p => p.day >= 1).map(p => {
    const big = p.steps >= 10000;
    const cx = X(p.day), cy = Y(p.total);
    const id = `${prefix}${p.day}`;
    const hot = hover?.id === id;
    const pick = { ...p, cx, cy, color, month: m, id };
    return (
      <g key={id}>
        {hot && <circle cx={cx} cy={cy} r={big ? 7.8 : 5.1} fill="none" stroke={color} strokeWidth="1.1" opacity="0.5" />}
        {big ? (
          <>
            <circle cx={cx} cy={cy} r="5.2" fill={color} stroke="#fff" strokeWidth="1.2" />
            <text x={cx} y={cy + 2} textAnchor="middle" fontSize="5.9" fontWeight="800" fill="#fff">10</text>
          </>
        ) : (
          <circle cx={cx} cy={cy} r="2.1" fill={hot ? color : '#fff'} stroke={color} strokeWidth="1.3" />
        )}
        {/* a hit area big enough to hover or tap without aiming at a 2px dot */}
        <circle
          cx={cx} cy={cy} r="7.5" fill="transparent" style={{ cursor: 'pointer' }}
          onMouseEnter={() => setHover(pick)}
          onClick={e => { e.stopPropagation(); setHover(h => (h?.id === id ? null : pick)); }}
        />
      </g>
    );
  });

  const bigCount = pts => pts.filter(p => p.steps >= 10000).length;

  return (
    <div className="pw-popup-overlay" onClick={onClose}>
      <div className="wg-modal wg-modal-wide" onClick={e => e.stopPropagation()}>
        <div className="wg-header">
          <span className="wg-title">Worm Graph</span>
          <button className="wg-close" onClick={onClose}>✕</button>
        </div>

        <div className="wg-body">
          <div className="wg-chart">
        <svg className="wg-svg" viewBox={`0 0 ${W} ${H}`} role="img"
             onMouseLeave={() => setHover(null)}
             aria-label={`Cumulative steps, ${shortLabel(curM)}${hasBase ? ` against ${shortLabel(baseM)}` : ''}`}>
          <text x="6" y="10" fontSize="8" fontWeight="800" fill="#6b7280">Steps</text>

          {yTicks.map(v => (
            <g key={`y${v}`}>
              <line x1={padL} y1={Y(v)} x2={W - padR} y2={Y(v)} stroke="#eef0f2" strokeWidth="1" />
              <text x={padL - 5} y={Y(v) + 2.8} textAnchor="end" fontSize="8" fill="#8b8578">{fmtK(v)}</text>
            </g>
          ))}

          {/* the month's target — the par score being chased */}
          {showTarget && (
            <g>
              <line x1={padL} y1={Y(target)} x2={W - padR} y2={Y(target)}
                    stroke="#d97706" strokeWidth="1.1" strokeDasharray="4 3" opacity="0.75" />
              <text x={W - padR} y={Y(target) - 3.5} textAnchor="end" fontSize="7.5" fontWeight="700" fill="#b45309">
                target {fmtK(target)}
              </text>
            </g>
          )}

          <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#d7dade" strokeWidth="1" />
          <line x1={padL} y1={padT + plotH} x2={W - padR} y2={padT + plotH} stroke="#d7dade" strokeWidth="1" />

          {xTicks.map(d => (
            <text key={`x${d}`} x={X(d)} y={padT + plotH + 13} textAnchor="middle" fontSize="8" fill="#8b8578">{d}</text>
          ))}
          <text x={padL + plotW / 2} y={H - 5} textAnchor="middle" fontSize="8" fontWeight="800" fill="#6b7280">Day of month</text>

          {hasBase && (
            <polyline points={path(basePts)} fill="none" stroke={WORM_BASE}
                      strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" />
          )}
          <polyline points={path(curPts)} fill="none" stroke={WORM_CUR}
                    strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" />

          {/* the hovered day, picked out before the dots so it sits under them */}
          {hover && (
            <line x1={hover.cx} y1={padT} x2={hover.cx} y2={padT + plotH}
                  stroke={hover.color} strokeWidth="0.9" strokeDasharray="3 3" opacity="0.5" />
          )}

          {hasBase && dots(basePts, WORM_BASE, baseM, 'b')}
          {dots(curPts, WORM_CUR, curM, 'c')}

          {hover && (() => {
            const lines = [
              `${hover.day} ${shortLabel(hover.month)}`,
              `${hover.steps.toLocaleString()} steps`,
              `total ${hover.total.toLocaleString()}`,
            ];
            const boxW = 8 + Math.max(...lines.map(l => l.length)) * 4.3;
            const boxH = 31;
            // keep it inside the plot, and flip below the point near the top
            const bx = Math.min(Math.max(hover.cx - boxW / 2, padL + 1), W - padR - boxW - 1);
            const below = hover.cy - boxH - 11 < padT;
            const by = below ? hover.cy + 11 : hover.cy - boxH - 11;
            return (
              <g pointerEvents="none">
                <rect x={bx} y={by} width={boxW} height={boxH} rx="4" fill="#1a1a2e" opacity="0.96" />
                <text x={bx + 5} y={by + 9.5} fontSize="7" fontWeight="800" fill="#FFCB05">{lines[0]}</text>
                <text x={bx + 5} y={by + 19} fontSize="7.5" fontWeight="800" fill="#fff">{lines[1]}</text>
                <text x={bx + 5} y={by + 27.5} fontSize="6.8" fill="#9ca8bd">{lines[2]}</text>
              </g>
            );
          })()}
        </svg>

            <div className="worm-legend">
              {hasBase && <span className="worm-key"><i style={{ background: WORM_BASE }} />{monthLabel(baseM)}</span>}
              <span className="worm-key"><i style={{ background: WORM_CUR }} />{monthLabel(curM)}</span>
              <span className="worm-key worm-key-note"><b>10</b> = 10k+ day</span>
            </div>
            <div className="worm-hint">Hover or tap a dot for that day's steps</div>
          </div>

          <div className="wg-side">
            <label className="wg-field">
              <span className="wg-field-label">Month</span>
              <select className="wg-select" value={curM} onChange={e => pickCur(e.target.value)}>
                {allMonths.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </label>
            <label className="wg-field">
              <span className="wg-field-label">Compare with</span>
              <select className="wg-select" value={baseM || ''} onChange={e => pickBase(e.target.value)}>
                <option value="">None</option>
                {allMonths.filter(m => m !== curM).map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </label>

            <div className="wg-stats">
              <div className="wg-stat">
                <span>{shortLabel(curM)}</span>
                <strong style={{ color: WORM_CUR }}>{curTotal.toLocaleString()}</strong>
              </div>
              {hasBase && (
                <div className="wg-stat">
                  <span>{shortLabel(baseM)}</span>
                  <strong style={{ color: WORM_BASE }}>{baseTotal.toLocaleString()}</strong>
                </div>
              )}
              {hasBase && (
                <div className="wg-stat">
                  <span>By day {curLast}</span>
                  <strong style={{ color: ahead ? '#15803d' : '#dc2626' }}>
                    {ahead ? '+' : '−'}{Math.abs(gap).toLocaleString()}
                  </strong>
                </div>
              )}
              <div className="wg-stat">
                <span>10k days</span>
                <strong>{bigCount(curPts)}{hasBase ? ` v ${bigCount(basePts)}` : ''}</strong>
              </div>
              {showTarget && (
                <div className="wg-stat">
                  <span>Target</span>
                  <strong style={{ color: '#b45309' }}>{target.toLocaleString()}</strong>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Reward reveal: a swipeable stack of what was just won ────────────────
// The Pokémon are already in the collection by the time this renders, so
// closing it half-way loses nothing — it is a reveal, not a claim step.
const TIER_TONE = { common: '#7a7a8a', rare: '#1a6fb5', epic: '#7c3aed', legendary: '#b8860b' };

function RewardCardStack({ cards, title, onDone }) {
  const [i, setI] = useState(0);
  const [dx, setDx] = useState(0);
  const [grid, setGrid] = useState(false);
  const from = useRef(null);

  const left = cards.length - i;
  const advance = () => { setDx(0); setI(n => Math.min(cards.length, n + 1)); };

  const down = e => { from.current = e.clientX; e.currentTarget.setPointerCapture?.(e.pointerId); };
  const move = e => { if (from.current !== null) setDx(e.clientX - from.current); };
  const up = () => {
    if (from.current === null) return;
    from.current = null;
    // past a third of a card's width counts as a swipe, otherwise it springs back
    if (Math.abs(dx) > 70) advance(); else setDx(0);
  };

  if (grid) {
    return (
      <div className="rcs">
        <div className="rcs-head">
          <span className="rcs-title">{title}</span>
          <button className="rcs-link" onClick={() => setGrid(false)}>back to cards</button>
        </div>
        <div className="rcs-grid">
          {cards.map((c, n) => (
            <div className="rcs-chip" key={n} style={{ borderColor: TIER_TONE[c.packTier] }}>
              <img src={c.sprite} alt="" loading="lazy" />
              <span>{c.name}</span>
            </div>
          ))}
        </div>
        <button className="rcs-done" onClick={onDone}>Done · {cards.length} added</button>
      </div>
    );
  }

  return (
    <div className="rcs">
      <div className="rcs-head">
        <span className="rcs-title">{title}</span>
        <span className="rcs-count">{Math.min(i + 1, cards.length)} / {cards.length}</span>
        <button className="rcs-link" onClick={() => setGrid(true)}>view all</button>
      </div>

      {left > 0 ? (
        <>
          <div className="rcs-deck" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
            {/* three deep is enough to read as a stack without 87 nodes on screen */}
            {cards.slice(i, i + 3).reverse().map((c, n, arr) => {
              const depth = arr.length - 1 - n;          // 0 = the card on top
              const top = depth === 0;
              return (
                <div
                  key={i + depth}
                  className={`rcs-card${top ? ' rcs-card-top' : ''}`}
                  style={{
                    borderColor: TIER_TONE[c.packTier],
                    transform: top
                      ? `translateX(${dx}px) rotate(${dx / 22}deg)`
                      : `translateY(${depth * 6}px) scale(${1 - depth * 0.04})`,
                    opacity: top ? 1 : 0.55,
                    transition: from.current === null ? 'transform 0.18s' : 'none',
                  }}
                >
                  <img className="rcs-sprite" src={c.sprite} alt="" draggable="false" />
                  <div className="rcs-name">{c.name}</div>
                  <div className="rcs-tier" style={{ color: TIER_TONE[c.packTier] }}>{c.packTier}</div>
                </div>
              );
            })}
          </div>
          <div className="rcs-controls">
            <button className="rcs-skip" onClick={() => setI(cards.length)}>skip to end</button>
            <button className="rcs-next" onClick={advance}>Next ›</button>
          </div>
          <div className="rcs-hint">swipe or tap Next</div>
        </>
      ) : (
        <div className="rcs-end">
          <div className="rcs-end-icon">✨</div>
          <div className="rcs-end-text">{cards.length} Pokémon added to your collection</div>
          <button className="rcs-done" onClick={onDone}>Done</button>
          <button className="rcs-link" onClick={() => { setI(0); setGrid(true); }}>see them all</button>
        </div>
      )}
    </div>
  );
}

// ─── Something arrived in the PC ─────────────────────────────────────────
// Catch, claim, hatch or evolve. Each item says whether its species was new to
// the Pokédex and whether it is a new entry in the PC — an evolution is the
// first without being the second.
function DexUnlockPopup({ items, names, onClose }) {
  const entries = items.map(it => ({
    ...it,
    name: it.name || names?.[it.dexId] || `#${it.dexId}`,
    sprite: it.sprite || pokemonSpriteUrl(it.dexId),
    tone: TIER_TONE[it.packTier] || '#cfc8ba',
  }));
  const fresh = entries.filter(e => e.isNew);
  const allFresh = fresh.length === entries.length;
  const anyStored = entries.some(e => e.stored);
  const one = entries.length === 1;

  return (
    <div className="pw-popup-overlay" onClick={onClose}>
      <div className="evo-modal dexnew-modal" onClick={e => e.stopPropagation()}>
        <div className="evo-header">
          <span className="evo-title">{fresh.length ? 'New to the Pokédex' : 'Added to the PC'}</span>
          <span className="evo-count">{entries.length}</span>
          <button className="evo-close" onClick={onClose}>✕</button>
        </div>
        <div className="dexnew-body">
          <div className="dexnew-spark">✨</div>
          {one ? (
            <>
              <img className="pw-popup-sprite dexnew-sprite" src={entries[0].sprite} alt="" />
              <div className="dexnew-name">{entries[0].name}</div>
            </>
          ) : (
            <div className="rcs-grid dexnew-grid">
              {entries.map(c => (
                <div className="rcs-chip" key={c.key} style={{ borderColor: c.tone }}>
                  <img src={c.sprite} alt="" loading="lazy" />
                  <span>{c.name}</span>
                  {/* worth marking when only some of a haul are new */}
                  {c.isNew && !allFresh && <i className="dexd-tag dexnew-chip-tag">new</i>}
                </div>
              ))}
            </div>
          )}
          {fresh.length > 0 && (
            <div className="dexnew-line">
              {allFresh ? 'Added to Pokédex' : `${fresh.length} added to Pokédex`}
            </div>
          )}
          {anyStored && (
            <div className={`dexnew-line${fresh.length ? ' dexnew-line-sub' : ''}`}>Stored in PC</div>
          )}
          <button className="rcs-done" onClick={onClose}>Nice!</button>
        </div>
      </div>
    </div>
  );
}

// A Pokémon with nothing left to evolve into. undefined means the background
// checker has not answered yet, which is not the same as "no".
function isMaxEvolved(p) {
  return (p.timesEvolved || 0) >= 2 || p.nextEvoDexId === null;
}

// Steps banked on a maxed Pokémon can never be spent, so they are stranded
// until a buddy takes them on.
function strandedSteps(pokemon, exceptUid) {
  const from = (pokemon || []).filter(p =>
    p.uid !== exceptUid && (p.buddySteps || 0) > 0 && isMaxEvolved(p));
  return { from, total: from.reduce((n, p) => n + (p.buddySteps || 0), 0) };
}

// The four buckets the collection shows. A legendary claimed from a vault
// milestone is stored as packTier 'epic', so it is identified by dexId.
function buddyTierOf(p, legendaryDexIds) {
  if (legendaryDexIds.has(Number(p.dexId))) return 'legendary';
  if (p.packTier === 'epic' || p.packTier === 'legendary') return 'epic';
  return p.packTier === 'rare' ? 'rare' : 'common';
}

const BUDDY_TIERS = [
  { key: 'legendary', label: 'Legendary', color: '#d97706', bg: 'rgba(217,119,6,0.08)', border: 'rgba(217,119,6,0.35)' },
  { key: 'epic',      label: 'Epic',      color: '#7c3aed', bg: 'rgba(124,58,237,0.08)', border: 'rgba(124,58,237,0.35)' },
  { key: 'rare',      label: 'Rare',      color: '#2B50A1', bg: 'rgba(43,80,161,0.08)',  border: 'rgba(43,80,161,0.35)'  },
  { key: 'common',    label: 'Common',    color: '#3d9e42', bg: 'rgba(61,158,66,0.08)',  border: 'rgba(61,158,66,0.35)'  },
];


// ─── Header clock ─────────────────────────────────────────────────────────
// Owns its own interval and state. Kept out of PokemonWalker because ticking
// a second-resolution clock through the parent's state re-rendered the whole
// ~5,400-line body once a second — including the 1,010-row Pokédex when open.
function HeaderClock({ dateStr }) {
  const [time, setTime] = useState('');

  useEffect(() => {
    const tick = () => {
      const now = new Date();
      let h = now.getHours();
      const m = String(now.getMinutes()).padStart(2, '0');
      const s = String(now.getSeconds()).padStart(2, '0');
      const ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12 || 12;
      setTime(`${h}:${m}:${s} ${ampm}`);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  return <div className="gba-screen-datetime">{dateStr} · {time}</div>;
}

// ─── Weight Graph ─────────────────────────────────────────────────────────

const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const monthLabel = m => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const fmtDMY = d => {
  const m = Number(String(d ?? '').slice(5, 7));
  if (String(d ?? '').length < 10 || !(m >= 1 && m <= 12)) return '—';
  return `${d.slice(8, 10)}-${MONTH_NAMES[m - 1].toUpperCase()}-${d.slice(0, 4)}`;
};
const dayNum = d => Math.round(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000);

function WeightGraphPopup({ history, onClose }) {
  const all = [...(history || [])].sort((a, b) => (a.date < b.date ? -1 : 1));   // oldest first for plotting
  const months = [...new Set(all.map(e => e.date.slice(0, 7)))].sort();

  const [startM, setStartM] = useState(months[0] || '');
  const [endM, setEndM] = useState(months[months.length - 1] || '');
  const [hover, setHover] = useState(null);   // {date, kg, cx, cy}

  // guard against an inverted range
  const lo = startM <= endM ? startM : endM;
  const hi = startM <= endM ? endM : startM;
  const pts = all.filter(e => e.date.slice(0, 7) >= lo && e.date.slice(0, 7) <= hi);

  // ── geometry ── (left/bottom padding leaves room for the axis titles)
  const W = 360, H = 232, PAD = { t: 14, r: 14, b: 46, l: 50 };
  const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;

  let body = null;
  if (pts.length === 0) {
    body = <div className="wg-empty">No weight logged in this range.</div>;
  } else {
    const xs = pts.map(p => dayNum(p.date));
    const ys = pts.map(p => p.kg);
    const x0 = Math.min(...xs), x1 = Math.max(...xs);
    const yMin = Math.min(...ys), yMax = Math.max(...ys);
    const pad = Math.max(0.5, (yMax - yMin) * 0.15) || 1;      // never a zero-height band
    const lowY = yMin - pad, highY = yMax + pad;

    const sx = v => PAD.l + (x1 === x0 ? iw / 2 : ((v - x0) / (x1 - x0)) * iw);
    const sy = v => PAD.t + ih - ((v - lowY) / (highY - lowY)) * ih;

    const coords = pts.map((p, i) => ({ ...p, cx: sx(xs[i]), cy: sy(ys[i]) }));
    const path = coords.map((c, i) => `${i ? 'L' : 'M'}${c.cx.toFixed(1)},${c.cy.toFixed(1)}`).join(' ');

    // least-squares trend line
    let trend = null;
    if (pts.length >= 2) {
      const n = pts.length;
      const mx = xs.reduce((a, b) => a + b, 0) / n;
      const my = ys.reduce((a, b) => a + b, 0) / n;
      let num = 0, den = 0;
      for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
      if (den !== 0) {
        const slope = num / den;
        const at = v => my + slope * (v - mx);
        trend = { x1: sx(x0), y1: sy(at(x0)), x2: sx(x1), y2: sy(at(x1)), perWeek: slope * 7 };
      }
    }

    const yTicks = [highY, (highY * 0.75 + lowY * 0.25), (highY + lowY) / 2, (highY * 0.25 + lowY * 0.75), lowY];
    // up to 4 date labels, always including the first and last
    const xTickIdx = [...new Set(
      pts.length <= 4
        ? pts.map((_, i) => i)
        : [0, Math.round((pts.length - 1) / 3), Math.round(((pts.length - 1) * 2) / 3), pts.length - 1]
    )];

    body = (
      <>
        <svg
          className="wg-svg"
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="xMidYMid meet"
          onMouseLeave={() => setHover(null)}
        >
          {/* horizontal gridlines + y tick values */}
          {yTicks.map((t, i) => (
            <g key={i}>
              <line x1={PAD.l} y1={sy(t)} x2={W - PAD.r} y2={sy(t)} stroke="#eef0f2" strokeWidth="1" />
              <text x={PAD.l - 6} y={sy(t) + 3} textAnchor="end" className="wg-axis">{t.toFixed(1)}</text>
            </g>
          ))}

          {/* axes */}
          <line x1={PAD.l} y1={PAD.t} x2={PAD.l} y2={PAD.t + ih} stroke="#9ca3af" strokeWidth="1.2" />
          <line x1={PAD.l} y1={PAD.t + ih} x2={W - PAD.r} y2={PAD.t + ih} stroke="#9ca3af" strokeWidth="1.2" />

          {/* x ticks + date labels */}
          {xTickIdx.map(i => {
            const c = coords[i];
            return (
              <g key={`x${i}`}>
                <line x1={c.cx} y1={PAD.t + ih} x2={c.cx} y2={PAD.t + ih + 4} stroke="#9ca3af" strokeWidth="1" />
                <text x={c.cx} y={PAD.t + ih + 14} textAnchor="middle" className="wg-axis">{c.date.slice(5)}</text>
              </g>
            );
          })}

          {/* axis titles */}
          <text
            className="wg-axis-title"
            transform={`translate(13 ${PAD.t + ih / 2}) rotate(-90)`}
            textAnchor="middle"
          >Weight (kg)</text>
          <text className="wg-axis-title" x={PAD.l + iw / 2} y={H - 6} textAnchor="middle">Date</text>

          {trend && (
            <line x1={trend.x1} y1={trend.y1} x2={trend.x2} y2={trend.y2}
                  stroke="#f59e0b" strokeWidth="1.5" strokeDasharray="4 3" />
          )}
          <path d={path} fill="none" stroke="#2B50A1" strokeWidth="1.8"
                strokeLinejoin="round" strokeLinecap="round" />

          {coords.map(c => {
            const on = hover?.date === c.date;
            return (
              <g key={c.date}>
                <circle cx={c.cx} cy={c.cy} r={on ? 4 : 2.6}
                        fill={on ? '#2B50A1' : '#fff'} stroke="#2B50A1" strokeWidth="1.4" />
                {/* generous invisible hit area — the dots are far too small to aim at */}
                <circle cx={c.cx} cy={c.cy} r="11" fill="transparent" style={{ cursor: 'pointer' }}
                        onMouseEnter={() => setHover(c)}
                        onTouchStart={() => setHover(c)} />
              </g>
            );
          })}

          {/* tooltip — flips to the left near the right edge so it never runs off */}
          {hover && (() => {
            const w = 78, h = 30;
            const flip = hover.cx + 10 + w > W - PAD.r;
            const bx = flip ? hover.cx - 10 - w : hover.cx + 10;
            const by = Math.min(Math.max(hover.cy - h / 2, PAD.t), PAD.t + ih - h);
            return (
              <g pointerEvents="none">
                <line x1={hover.cx} y1={PAD.t} x2={hover.cx} y2={PAD.t + ih}
                      stroke="#2B50A1" strokeWidth="0.8" strokeDasharray="2 2" opacity="0.5" />
                <rect x={bx} y={by} width={w} height={h} rx="4"
                      fill="#1a1a2e" stroke="#FFCB05" strokeWidth="1" />
                <text x={bx + w / 2} y={by + 12} textAnchor="middle" className="wg-tip-date">{hover.date}</text>
                <text x={bx + w / 2} y={by + 23} textAnchor="middle" className="wg-tip-kg">{hover.kg.toFixed(1)} kg</text>
              </g>
            );
          })()}
        </svg>

        <div className="wg-legend">
          <span><i className="wg-key wg-key-line" /> weight</span>
          {trend && <span><i className="wg-key wg-key-trend" /> trend</span>}
        </div>
      </>
    );
  }

  // summary stats for the side panel
  const stats = (() => {
    if (pts.length === 0) return null;
    const ys = pts.map(p => p.kg);
    const net = ys[ys.length - 1] - ys[0];
    return { n: pts.length, net, min: Math.min(...ys), max: Math.max(...ys) };
  })();

  return (
    <div className="pw-popup-overlay" onClick={onClose}>
      <div className="wg-modal" onClick={e => e.stopPropagation()}>
        <div className="wg-header">
          <span className="wg-title">Weight Graph</span>
          <button className="wg-close" onClick={onClose}>✕</button>
        </div>

        <div className="wg-body">
          <div className="wg-chart">{body}</div>

          <div className="wg-side">
            <label className="wg-field">
              <span className="wg-field-label">Start month</span>
              <select className="wg-select" value={startM} onChange={e => setStartM(e.target.value)}>
                {months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </label>
            <label className="wg-field">
              <span className="wg-field-label">End month</span>
              <select className="wg-select" value={endM} onChange={e => setEndM(e.target.value)}>
                {months.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </label>

            {stats && (
              <div className="wg-stats">
                <div className="wg-stat"><span>Entries</span><strong>{stats.n}</strong></div>
                <div className="wg-stat">
                  <span>Net</span>
                  <strong style={{ color: stats.net <= 0 ? '#15803d' : '#dc2626' }}>
                    {stats.net > 0 ? '+' : ''}{stats.net.toFixed(1)} kg
                  </strong>
                </div>
                <div className="wg-stat"><span>Low</span><strong>{stats.min.toFixed(1)}</strong></div>
                <div className="wg-stat"><span>High</span><strong>{stats.max.toFixed(1)}</strong></div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── 100-day manual-log challenge card ────────────────────────────────────

function DayChallengeCard({ cfg, state, open, onToggle, onLog, onUndo, onClaim }) {
  const c = state || { daysDone: 0, lastLogDate: null, log: [] };
  if (c.claimedReward) return null;

  const today = todayString();
  const done = Math.min(c.daysDone || 0, cfg.target);
  const left = Math.max(0, cfg.target - done);
  const pct = (done / cfg.target) * 100;
  const loggedToday = c.lastLogDate === today;
  const complete = done >= cfg.target;
  // a failed challenge drops off entirely — the loss is recorded in the log
  if (c.failedOn) return null;
  const notStarted = !!cfg.start && today < cfg.start;
  const idleLeft = Math.max(0, IDLE_FAIL_DAYS - daysBetween(c.lastLogDate || c.startedOn || today, today));

  return (
    <div className="gba-section">
      <button className="wc-toggle-btn" onClick={onToggle}>
        {cfg.icon} {cfg.title}
        {complete
          ? <span className="obj-updated-badge">Claim!</span>
          : notStarted
            ? <span className="obj-pending-badge">Starts {fmtDMY(cfg.start).slice(0, 6)}</span>
            : loggedToday
              ? <span className="obj-updated-badge">Logged Today</span>
              : <span className="obj-pending-badge">Log Today</span>}
      </button>

      {open && (
        <div style={{ padding: '4px 0' }}>
          {cfg.rules && (
            <div className="dcf-rule">
              <span className="dcf-rule-k">Rules</span>
              <span className="dcf-rule-t">
                {cfg.rules.map((r, i) => <span className="dcf-rule-line" key={i}>{r}</span>)}
              </span>
            </div>
          )}
          {notStarted && (
            <div className="dcf-rule">
              <span className="dcf-rule-k">Starts</span>
              <span className="dcf-rule-t">
                <b>{fmtDMY(cfg.start)}</b> — logging opens then, and the weekly-logging rule starts with it.
              </span>
            </div>
          )}
          {!complete && !notStarted && (
            <div className={`dcf-rule${idleLeft <= 3 ? ' dcf-rule-warn' : ''}`}>
              <span className="dcf-rule-k">Keep it alive</span>
              <span className="dcf-rule-t">
                Log at least once a week. {idleLeft === 0
                  ? <b>Log today or this fails</b>
                  : <>{idleLeft} day{idleLeft === 1 ? '' : 's'} of silence left</>} — failing costs {IDLE_FAIL_PENALTY} random commons.
              </span>
            </div>
          )}
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
              <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
              <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>{cfg.target} days</div>
              <div style={{ fontSize: 8, color: '#b45309' }}>{cfg.subtitle}</div>
            </div>
            <div style={{ flex: 1, background: complete ? '#dcfce7' : '#f0f9ff', borderRadius: 6, padding: '6px 8px', border: `1px solid ${complete ? '#86efac' : '#bae6fd'}` }}>
              <div style={{ fontSize: 8, color: '#374151', fontWeight: 700 }}>DONE</div>
              <div style={{ fontSize: 13, fontWeight: 900, color: complete ? '#15803d' : '#0369a1' }}>{done}</div>
              <div style={{ fontSize: 8, color: '#6b7280' }}>{complete ? '✓ Complete!' : `${left} to go`}</div>
            </div>
            <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
              <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
              <div style={{ fontSize: 11, fontWeight: 900, color: '#15803d' }}>10 Epic</div>
              <div style={{ fontSize: 8, color: '#6b7280' }}>Pokémon</div>
            </div>
          </div>

          <div style={{ marginBottom: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, color: '#6b7280', marginBottom: 3 }}>
              <span>{done} / {cfg.target}</span>
              <span>{Math.floor(pct)}%</span>
            </div>
            <div style={{ height: 7, background: '#e5e7eb', borderRadius: 4, overflow: 'hidden' }}>
              <div style={{ width: `${pct}%`, height: '100%', background: complete ? '#16a34a' : '#f59e0b', borderRadius: 4, transition: 'width .3s ease' }} />
            </div>
          </div>

          {complete ? (
            <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
              onClick={onClaim}>
              🏆 You did it! Claim 10 Epic
            </button>
          ) : (
            <button
              style={{ width: '100%', padding: '8px', background: (loggedToday || notStarted) ? '#e5e7eb' : '#16a34a', color: (loggedToday || notStarted) ? '#6b7280' : '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: (loggedToday || notStarted) ? 'default' : 'pointer', marginBottom: 6 }}
              onClick={onLog}
              disabled={loggedToday || notStarted}
            >
              {notStarted ? `Starts ${fmtDMY(cfg.start)}` : loggedToday ? '✓ Logged today' : `${cfg.icon} Log today`}
            </button>
          )}

          {loggedToday && !complete && (
            <button style={{ width: '100%', padding: '5px', background: 'none', color: '#9ca3af', border: '1px solid #e5e7eb', borderRadius: 5, fontWeight: 700, fontSize: 8, cursor: 'pointer' }}
              onClick={onUndo}>
              Undo today's log
            </button>
          )}

          {(c.log || []).length > 0 && (
            <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginTop: 8 }}>
              Last logged: {c.log[0]}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Pack Opening Screen ──────────────────────────────────────────────────

function PackOpeningScreen({ tier, isEgg, onClose, onCatch, onBoostSpent }) {
  const [phase, setPhase] = useState('facedown'); // facedown | loading | result | error
  const [fetched, setFetched] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  const handleTap = async () => {
    if (phase !== 'facedown') return;
    setPhase('loading');
    try {
      const ownedIds = window.__pw_owned_dex_ids__ || new Set();
      // An aimed boost gets first refusal on this pack. Rolled once here so the
      // result cannot change between the reveal and the catch. Eggs are exempt.
      const boost = isEgg ? null : (window.__pw_active_boost__ || null);
      const won = boost && Math.random() * 100 < boost.pct;
      const data = isEgg
        ? await fetchBaseFormPokemon(tier, ownedIds)
        : await fetchPokemonById(won ? boost.dexId : pickFromPool(tier, ownedIds));
      if (boost) onBoostSpent?.(won);     // spent either way, hit or miss
      setFetched(data);
      setPhase('result');
    } catch (e) {
      setErrorMsg('Failed to load Pokémon. Check your connection and try again.');
      setPhase('error');
    }
  };

  const isNew = fetched && !(window.__pw_owned_dex_ids__ || new Set()).has(fetched.dexId);
  const dupCount = fetched
    ? ((window.__pw_all_pokemon__ || []).filter(p => p.dexId === fetched.dexId).length)
    : 0;

  return (
    <div className="pw-pack-overlay">
      <div
        className="pw-pack-glow"
        style={{ background: tierGlow(tier) }}
      />
      <button className="pw-pack-back-btn" onClick={onClose}>← Back</button>
      <div className="pw-pack-modal">
        <div className={`pw-pack-tier-label ${tier}`}>{isEgg ? '🥚 Egg Hatch' : `${tier} pack`}</div>

        {phase === 'facedown' && (
          <>
            <span className="pw-pack-card-face" onClick={handleTap} role="button" tabIndex={0}
              onKeyDown={e => e.key === 'Enter' && handleTap()}>
              {isEgg ? '🥚' : '🂠'}
            </span>
            <div className="pw-pack-tap-hint">{isEgg ? 'Tap to hatch' : 'Tap to open'}</div>
          </>
        )}

        {phase === 'loading' && (
          <div className="pw-pack-loading">{isEgg ? 'Hatching…' : 'Catching Pokémon…'}</div>
        )}

        {phase === 'error' && (
          <>
            <div className="pw-pack-error">⚠ {errorMsg}</div>
            <button className="pw-pack-store-btn" onClick={() => setPhase('facedown')}>Try Again</button>
          </>
        )}

        {phase === 'result' && fetched && (
          <div className="pw-pack-result">
            {fetched.sprite ? (
              <img src={fetched.sprite} alt={fetched.name} className="pw-result-sprite" />
            ) : (
              <div style={{ fontSize: 64, marginBottom: 8 }}>❓</div>
            )}
            <div className="pw-result-name">{fetched.name}</div>
            <div className="pw-result-types">
              {fetched.types.map(t => <TypeBadge key={t} type={t} />)}
            </div>
            {isNew ? (
              <div className="pw-new-badge">✨ New!</div>
            ) : (
              <div className="pw-dup-text">Duplicate ×{dupCount + 1}</div>
            )}
            <div className="pw-pack-actions">
              <button className="pw-pack-add-btn" onClick={() => onCatch(fetched)}>
                → Catch!
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Midnight Warning ─────────────────────────────────────────────────────

function MidnightWarning({ spendable, onSpend, onDeposit, onIgnore }) {
  return (
    <div className="pw-midnight-overlay">
      <div className="pw-midnight-modal">
        <div className="pw-midnight-icon">🌙</div>
        <div className="pw-midnight-title">Almost Midnight!</div>
        <div className="pw-midnight-msg">
          It's 11:48 PM. Your spendable steps reset at midnight. Use them or deposit them to your vault!
        </div>
        <div className="pw-midnight-steps">{fmtFull(spendable)} steps</div>
        <div className="pw-midnight-btns">
          <button className="pw-mid-spend-btn" onClick={onSpend}>
            🎁 Unlock Rewards
          </button>
          <button className="pw-mid-deposit-btn" onClick={onDeposit}>
            🏦 Deposit All to Vault
          </button>
          <button className="pw-mid-ignore-btn" onClick={onIgnore}>
            Ignore
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Weight Graph ────────────────────────────────────────────────────────

function WeightGraph({ history }) {
  const [tooltip, setTooltip] = useState(null);
  if (!history || history.length < 1) return null;
  const recent = history.slice(-14);
  const kgs = recent.map(e => e.kg);
  const rawMin = Math.min(...kgs);
  const rawMax = Math.max(...kgs);
  const pad = Math.max((rawMax - rawMin) * 0.4, 2);
  const minKg = rawMin - pad;
  const maxKg = rawMax + pad;
  const range = maxKg - minKg || 1;

  const SPACING = 28; // fixed px per day — never shrinks
  const H = 170;
  const PL = 38, PR = 16, PT = 14, PB = 28;
  const plotW = Math.max(SPACING * Math.max(recent.length - 1, 1), 240);
  const W = PL + plotW + PR;
  const plotH = H - PT - PB;

  const xOf = i => PL + (i / Math.max(recent.length - 1, 1)) * plotW;
  const yOf = kg => PT + (1 - (kg - minKg) / range) * plotH;

  const yTickCount = 5;
  const rawRange = rawMax - rawMin || 2;
  const yStep = Math.ceil(rawRange / (yTickCount - 1)) || 1;
  const yStart = Math.floor(rawMin);
  const yTicks = Array.from({ length: yTickCount }, (_, i) => yStart + i * yStep);

  const xTickIdxs = recent.length === 1
    ? [0]
    : [...new Set([0, Math.floor((recent.length - 1) / 2), recent.length - 1])];

  const fmtDate = dateStr => {
    const d = new Date(dateStr + 'T00:00:00');
    return `${d.toLocaleString('default', { month: 'short' })} ${d.getDate()}`;
  };

  const bandAt = recent.map((_, i) => calcBollinger(recent.slice(0, i + 1)));
  const bandSegs = bandAt.map((b, i) => b ? { i, upper: b.upper, lower: b.lower } : null).filter(Boolean);
  const linePath = recent.length > 1
    ? recent.map((e, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(e.kg).toFixed(1)}`).join(' ')
    : null;
  const upperPts = bandSegs.map(s => `${xOf(s.i).toFixed(1)},${yOf(s.upper).toFixed(1)}`);
  const lowerPts = bandSegs.map(s => `${xOf(s.i).toFixed(1)},${yOf(s.lower).toFixed(1)}`);

  return (
    <div style={{ overflowX: 'auto', overflowY: 'hidden', borderRadius: 10, border: '1px solid #e5e7eb' }}>
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} style={{ display: 'block', background: '#f8fafc' }}>
      {/* Grid lines */}
      {yTicks.map(v => (
        <line key={v} x1={PL} y1={yOf(v).toFixed(1)} x2={W - PR} y2={yOf(v).toFixed(1)}
          stroke="#e5e7eb" strokeWidth="1" />
      ))}
      {/* Y-axis labels */}
      {yTicks.map(v => (
        <text key={v} x={PL - 6} y={yOf(v)} textAnchor="end" dominantBaseline="middle"
          fontSize="9" fill="#9ca3af" fontFamily="Inter, sans-serif" fontWeight="600">{v}</text>
      ))}
      {/* kg label */}
      <text x={10} y={PT + plotH / 2} textAnchor="middle" dominantBaseline="middle"
        fontSize="8" fill="#9ca3af" fontWeight="700"
        transform={`rotate(-90, 10, ${PT + plotH / 2})`}>kg</text>
      {/* X-axis labels */}
      {xTickIdxs.map(i => (
        <text key={i} x={xOf(i).toFixed(1)} y={H - 7} textAnchor="middle"
          fontSize="9" fill="#9ca3af" fontFamily="Inter, sans-serif" fontWeight="600">{fmtDate(recent[i].date)}</text>
      ))}
      {/* Axis lines */}
      <line x1={PL} y1={PT} x2={PL} y2={PT + plotH} stroke="#d1d5db" strokeWidth="1" />
      <line x1={PL} y1={PT + plotH} x2={W - PR} y2={PT + plotH} stroke="#d1d5db" strokeWidth="1" />
      {/* Bollinger band fill */}
      {bandSegs.length > 1 && (
        <polygon points={[...upperPts, ...[...lowerPts].reverse()].join(' ')} fill="rgba(99,102,241,0.08)" />
      )}
      {upperPts.length > 1 && <polyline points={upperPts.join(' ')} fill="none" stroke="#ef4444" strokeWidth="1.5" strokeDasharray="4,3" opacity="0.7" />}
      {lowerPts.length > 1 && <polyline points={lowerPts.join(' ')} fill="none" stroke="#16a34a" strokeWidth="1.5" strokeDasharray="4,3" opacity="0.7" />}
      {/* Weight line */}
      {linePath && <path d={linePath} fill="none" stroke="#6366f1" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />}
      {/* Dots */}
      {recent.map((entry, i) => {
        const b = bandAt[i];
        const color = b ? (entry.kg > b.upper ? '#ef4444' : entry.kg < b.lower ? '#16a34a' : '#6366f1') : '#6366f1';
        const isLast = i === recent.length - 1;
        return (
          <g key={i} style={{ cursor: 'crosshair' }}
            onMouseEnter={() => setTooltip({ x: xOf(i), y: yOf(entry.kg), date: fmtDate(entry.date), kg: entry.kg })}
            onMouseLeave={() => setTooltip(null)}
          >
            {isLast && <circle cx={xOf(i)} cy={yOf(entry.kg)} r={9} fill={color} opacity="0.15" />}
            <circle cx={xOf(i)} cy={yOf(entry.kg)} r={isLast ? 5 : 3}
              fill={color} stroke="#f8fafc" strokeWidth="1.5" />
            <circle cx={xOf(i)} cy={yOf(entry.kg)} r={10} fill="transparent" />
          </g>
        );
      })}
      {/* Hover tooltip */}
      {tooltip && (() => {
        const tw = 72, th = 30, tx = Math.min(Math.max(tooltip.x - tw / 2, PL), W - PR - tw);
        const ty = tooltip.y - th - 8 < PT ? tooltip.y + 10 : tooltip.y - th - 8;
        return (
          <g style={{ pointerEvents: 'none' }}>
            <rect x={tx} y={ty} width={tw} height={th} rx={5} fill="#1e293b" opacity="0.88" />
            <text x={tx + tw / 2} y={ty + 11} textAnchor="middle" fontSize="9" fill="#e2e8f0" fontWeight="700" fontFamily="Inter, sans-serif">{tooltip.date}</text>
            <text x={tx + tw / 2} y={ty + 23} textAnchor="middle" fontSize="10" fill="#7dd3fc" fontWeight="800" fontFamily="Inter, sans-serif">{tooltip.kg} kg</text>
          </g>
        );
      })()}
    </svg>
    </div>
  );
}

// ─── Main Component ──────────────────────────────────────────────────────

export default function PokemonWalker({ onStop }) {
  const [appState, setAppState] = useState(() => loadState());
  const [stepInput, setStepInput] = useState('');
  const [pendingDeposit, setPendingDeposit] = useState(null);   // post-save deposit prompt; null = hidden
  const [deltaFlash, setDeltaFlash] = useState(null);
  const [packOpening, setPackOpening] = useState(null); // tier string or null
  const [milestoneReveal, setMilestoneReveal] = useState(null);
  const [eggOpening, setEggOpening] = useState(null);  // tier string when hatching egg, null otherwise
  const [detailPokemon, setDetailPokemon] = useState(null);
  const [showPokedex, setShowPokedex] = useState(false);
  const [showMidnight, setShowMidnight] = useState(false);
  const [evolving, setEvolving] = useState(null); // uid of Pokémon being evolved
  const [launchInput, setLaunchInput] = useState('');
  const [packWarning, setPackWarning] = useState(null); // '9pm' | '11pm' | null
  const [stepsWarning, setStepsWarning] = useState(false);
  const [editingSpendable, setEditingSpendable] = useState(false);
  const [spendableEditVal, setSpendableEditVal] = useState('');
  const [showLoanPanel, setShowLoanPanel] = useState(false);
  const [takingLoan, setTakingLoan] = useState(false);
  const [showEggPanel, setShowEggPanel] = useState(false);
  const [showChallengePanel, setShowChallengePanel] = useState(false);
  const [showBuddyDetail, setShowBuddyDetail] = useState(false);
  const [buddyNextEvoId, setBuddyNextEvoId] = useState(undefined);
  const [acceptingDT, setAcceptingDT] = useState(false);
  const [selectedCollateral, setSelectedCollateral] = useState(null);
  const [showVaultPanel, setShowVaultPanel] = useState(false);
  const [showMyPokemonPanel, setShowMyPokemonPanel] = useState(false);
  const [showSystemsPanel, setShowSystemsPanel] = useState(false);
  const [showFastingPanel, setShowFastingPanel] = useState(false);
  const [fastingPending, setFastingPending] = useState(null);
  const [fastingPickedPoke, setFastingPickedPoke] = useState(null);
  const [freeEvolving, setFreeEvolving] = useState(false);
  const [showSugarPanel, setShowSugarPanel] = useState(false);
  const [sugarPending, setSugarPending] = useState(null);
  const [sugarPickedPoke, setSugarPickedPoke] = useState(null);
  const [freeEvolvingSugar, setFreeEvolvingSugar] = useState(false);
  const [startingDaycare, setStartingDaycare] = useState(false);
  const [showDaycarePanel, setShowDaycarePanel] = useState(false);
  const [showStepsHistoryPanel, setShowStepsHistoryPanel] = useState(false);
  const [showDaycareDetail, setShowDaycareDetail] = useState(false);
  const [regionFilter, setRegionFilter] = useState(null);
  const [showTeamList, setShowTeamList] = useState(false);
  const [openTiers, setOpenTiers] = useState({});
  const [showEvoRecords, setShowEvoRecords] = useState(false);
  const [showHatchRecords, setShowHatchRecords] = useState(false);
  const [showTimingPanel, setShowTimingPanel] = useState(false);
  const [showTreadmillPanel, setShowTreadmillPanel] = useState(false);
  const [treadmillConfirming, setTreadmillConfirming] = useState(null);
  const treadmillConfirmTimer = useRef(null);
  const [showInclinePanel, setShowInclinePanel] = useState(false);
  const [inclineConfirming, setInclineConfirming] = useState(null);
  const inclineConfirmTimer = useRef(null);
  const [showDistancePanel, setShowDistancePanel] = useState(false);
  const [showMonthlyPanel, setShowMonthlyPanel] = useState(false);
  const [showWormGraph, setShowWormGraph] = useState(false);
  // which choice fields have their free-text box open, keyed by field
  const [rameezCustom, setRameezCustom] = useState({});
  const [showStatPicker, setShowStatPicker] = useState(false);
  const [statGroup, setStatGroup] = useState('All');   // group filter inside the stats popup
  const [openBadgePanel, setOpenBadgePanel] = useState(null);
  const [openBadgeHistory, setOpenBadgeHistory] = useState(null);
  const [openBadgeMonth, setOpenBadgeMonth] = useState(null);
  const [topStat, setTopStat] = useState(null);           // stat id whose breakdown is open
  const [showBuddyPicker, setShowBuddyPicker] = useState(false);
  const [buddyPickTier, setBuddyPickTier] = useState(null);   // null = the tier tiles
  const [buddyPickUid, setBuddyPickUid] = useState(null);     // null = the grid
  const [buddyCarryArmed, setBuddyCarryArmed] = useState(false);  // stranded steps follow the next pick
  const [dexRegion, setDexRegion] = useState('Kanto');
  const [showDexList, setShowDexList] = useState(false);
  const [pcTier, setPcTier] = useState(null);            // which PC box is open
  const [showPcAll, setShowPcAll] = useState(false);     // the whole PC in one list
  const [boostTarget, setBoostTarget] = useState(null);  // dexId the boost picker is open for
  const [boostPickFor, setBoostPickFor] = useState(null);     // itemId whose Pokédex is open
  const [boostPickRegion, setBoostPickRegion] = useState('Kanto');
  const [showItems, setShowItems] = useState(false);     // the Items box on the Pokémon tab
  const [pcSort, setPcSort] = useState('new');           // new | old | az
  const [pcQuery, setPcQuery] = useState('');            // PC search box
  const [dexUnlocks, setDexUnlocks] = useState([]);      // dexIds awaiting their fanfare
  const [showWeightGoalPanel, setShowWeightGoalPanel] = useState(false);
  const [buddySwapOpen, setBuddySwapOpen] = useState(false);
  const [buddySwapTier, setBuddySwapTier] = useState(null);
  const [dexNames, setDexNames] = useState(pokedexNameCache || {});
  const [showDaycareStart, setShowDaycareStart] = useState(false);
  const [vaultTab, setVaultTab] = useState('ladder');     // 'ladder' = free rungs, 'exchange' = priced
  const [badgeReveal, setBadgeReveal] = useState(null);   // {key, month, cards}
  const [claimingBadge, setClaimingBadge] = useState(null);
  const [distanceInput, setDistanceInput] = useState('');
  const [showWeightPanel, setShowWeightPanel] = useState(false);
  const [weightInput, setWeightInput] = useState('');
  const [weightResult, setWeightResult] = useState(null);
  const [showWaterPanel, setShowWaterPanel] = useState(false);
  const [waterInput, setWaterInput] = useState('');
  const [showCaloriesPanel, setShowCaloriesPanel] = useState(false);
  const [calConsumedInput, setCalConsumedInput] = useState('');
  const [calBurntInput, setCalBurntInput] = useState('');
  const [showWifeChallengePanel, setShowWifeChallengePanel] = useState(false);
  const [wifeChallengeInput, setWifeChallengeInput] = useState('');
  const [claimingVictory, setClaimingVictory] = useState(false);
  const [victoryStarters, setVictoryStarters] = useState(null);
  const [showWeddingPanel, setShowWeddingPanel] = useState(false);
  const [showRNPanel, setShowRNPanel] = useState(false);
  const [showPrudhviPanel, setShowPrudhviPanel] = useState(false);
  const [showPrudhviWeddingPanel, setShowPrudhviWeddingPanel] = useState(false);
  const [showSingaporePanel, setShowSingaporePanel] = useState(false);
  const [showNovPanel, setShowNovPanel] = useState(false);
  const [showDecPanel, setShowDecPanel] = useState(false);
  const [showRunPanel, setShowRunPanel] = useState(false);
  const [openQuotaPanel, setOpenQuotaPanel] = useState(null);   // 'sweets' | 'rice' | null
  const [showRameezPanel, setShowRameezPanel] = useState(false);
  const [rameezDraft, setRameezDraft] = useState(null);   // null = form closed
  const [rameezEditDate, setRameezEditDate] = useState(null);   // null = today
  const [showRameezHistory, setShowRameezHistory] = useState(false);
  const [rameezViewDate, setRameezViewDate] = useState(null);   // day popup
  const [rameezSync, setRameezSync] = useState({ state: 'idle', msg: '' });
  const [quotaInput, setQuotaInput] = useState({});
  const [openDayChallenge, setOpenDayChallenge] = useState(null);   // 'ganji' | 'acv' | null
  const [generatingWeddingImage, setGeneratingWeddingImage] = useState(false);
  const [weddingImage, setWeddingImage] = useState(null);
  const [claimingWeddingReward, setClaimingWeddingReward] = useState(false);
  const [claimingTrainer, setClaimingTrainer] = useState(null);
  const [showLogStepsDropdown, setShowLogStepsDropdown] = useState(false);
  const [stepsLogMonth, setStepsLogMonth] = useState('');   // '' = every month
  const [showLogMonthlyDropdown, setShowLogMonthlyDropdown] = useState(false);
  const [showLogMilestonesDropdown, setShowLogMilestonesDropdown] = useState(false);
  const [showLogDistanceDropdown, setShowLogDistanceDropdown] = useState(false);
  const [showLogChallengesDropdown, setShowLogChallengesDropdown] = useState(false);
  const [showLogCaloriesDropdown, setShowLogCaloriesDropdown] = useState(false);
  const [showLogWeightDropdown, setShowLogWeightDropdown] = useState(false);
  const [showLogWaterDropdown, setShowLogWaterDropdown] = useState(false);
  const [showWeightGraph, setShowWeightGraph] = useState(false);
  const [mysteryIds] = useState(() => ({
    common: POOLS.common[Math.floor(Math.random() * POOLS.common.length)],
    rare: POOLS.rare[Math.floor(Math.random() * POOLS.rare.length)],
    epic: POOLS.epic[Math.floor(Math.random() * POOLS.epic.length)],
  }));
  const claimingMilestonesRef = useRef(new Set());   // milestone keys with a claim in flight
  const claimingRewardRef = useRef(new Set());       // challenge keys with a reward claim in flight
  const [saveFailed, setSaveFailed] = useState(false);
  const [backupNoticeSeen, setBackupNoticeSeen] = useState(false);
  const [restoreMsg, setRestoreMsg] = useState(null);
  const restoreInputRef = useRef(null);
  const midnightChecked = useRef(false);
  const packWarningChecked = useRef({ '9pm': false, '11pm': false });
  const stepsWarningChecked = useRef(false);
  const evoCheckedUids = useRef(new Set());

  // When the Pokémon panel or the buddy picker opens, fill in each Pokémon's
  // evolution facts: what it becomes next, and whether anything comes before it
  // (the second is what decides 50k vs 100k).
  useEffect(() => {
    if (!(showMyPokemonPanel || showBuddyPicker) || !appState) return;
    const unchecked = appState.pokemon.filter(p =>
      (p.nextEvoDexId === undefined || p.hasPreEvo === undefined) && !evoCheckedUids.current.has(p.uid));
    if (unchecked.length === 0) return;
    unchecked.forEach(p => evoCheckedUids.current.add(p.uid));
    Promise.all(
      unchecked.map(async p => ({
        uid: p.uid,
        ...(await fetchEvoInfo(p.dexId).catch(() => ({ next: null, hasPreEvo: null }))),
      }))
    ).then(results => {
      setAppState(prev => ({
        ...prev,
        pokemon: prev.pokemon.map(p => {
          const r = results.find(r => r.uid === p.uid);
          return r ? { ...p, nextEvoDexId: r.next ?? null, hasPreEvo: r.hasPreEvo } : p;
        }),
      }));
    });
  }, [showMyPokemonPanel, showBuddyPicker]);


  // ─── Keep window refs for PackOpeningScreen ───────────────────────────
  useEffect(() => {
    if (appState) {
      window.__pw_owned_dex_ids__ = new Set(appState.pokemon.map(p => p.dexId));
      window.__pw_all_pokemon__ = appState.pokemon;
      const t = packOpening;
      // one pack spends one boost — the best one aimed at this tier, so the
      // others stay put for the packs after it
      const best = !t ? null : (appState.activeBoosts || [])
        .filter(a => a.tier === t)
        .map(a => ({ ...a, pct: shopItem(`${a.tier}:${a.grade}`)?.pct || 0 }))
        .sort((a, b) => b.pct - a.pct)[0] || null;
      window.__pw_active_boost__ = best ? { dexId: Number(best.dexId), pct: best.pct } : null;
    }
  }, [appState, packOpening]);

  // Spent when the pack is opened, whether or not it landed.
  const handleBoostSpent = (won) => {
    const spentOn = window.__pw_active_boost__?.dexId;
    if (!spentOn) return;
    setAppState(prev => ({
      ...prev,
      activeBoosts: (prev.activeBoosts || []).filter(a => Number(a.dexId) !== Number(spentOn)),
    }));
    if (!won) {
      setDeltaFlash('The boost missed — item spent');
      setTimeout(() => setDeltaFlash(null), 3500);
    }
  };

  // ─── Save file download / restore ───────────────────────────────────
  const handleDownloadSave = () => {
    try {
      const raw = localStorage.getItem(LS_KEY) || JSON.stringify(appState);
      const url = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `pokemon-walker-save-${todayString()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setRestoreMsg('Save downloaded.');
    } catch {
      setRestoreMsg('Could not build the download.');
    }
    setTimeout(() => setRestoreMsg(null), 4000);
  };

  const handleRestoreSave = (file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        // only accept something that actually looks like a save
        if (!parsed?.initialized || !Array.isArray(parsed.pokemon)) {
          setRestoreMsg('That file is not a Pokémon Walker save.');
          setTimeout(() => setRestoreMsg(null), 5000);
          return;
        }
        const steps = (parsed.stepHistory || []).length;
        if (!window.confirm(
          `Restore this save?\n\n${parsed.pokemon.length} Pokémon · ${steps} logged days\n` +
          `Vault ${(parsed.stepVault || 0).toLocaleString()}\n\nThis replaces everything currently in the app.`
        )) return;
        localStorage.setItem(LS_KEY, JSON.stringify(parsed));
        localStorage.setItem(LS_BACKUP_KEY, JSON.stringify(parsed));
        location.reload();
      } catch {
        setRestoreMsg('That file could not be read as JSON.');
        setTimeout(() => setRestoreMsg(null), 5000);
      }
    };
    reader.readAsText(file);
  };

  // The Pokédex lists all 1010, so it needs the full name map, not just what
  // is owned. Cached module-side, so this fetches once per session.
  useEffect(() => {
    let cancelled = false;
    loadPokedexNames().then(map => { if (!cancelled) setDexNames(map); });
    return () => { cancelled = true; };
  }, []);

  // ─── Persist ────────────────────────────────────────────────────────
  useEffect(() => {
    if (!appState) return;
    setSaveFailed(!saveState(appState));
  }, [appState]);

  // ─── Silver & Golden Month ───────────────────────────────────────────
  // The Pokémon land in the collection in the same write that marks the month
  // claimed, so the reveal that follows is presentation only — closing it
  // early, or a reload mid-swipe, costs nothing.
  const handleClaimMonthBadge = async (key, month) => {
    const guard = `badge-${key}-${month}`;
    if (claimingRewardRef.current.has(guard)) return;
    const already = appState.monthBadges?.[month] || [];
    if (already.includes(key)) return;
    // claiming down the ladder would owe nothing, so it is not offered
    if (MONTH_BADGES[key].rank <= paidSoFar(already).rank) return;
    const cfg = MONTH_BADGES[key];
    // only the difference: a month that already paid Steel owes Gold minus Steel
    const owed = owedFor(key, already);
    claimingRewardRef.current.add(guard);
    setClaimingBadge(guard);
    try {
      const granted = await grantPokemonByTier(owed.grant, appState.pokemon.map(p => p.dexId));
      let wrote = false;
      setAppState(prev => {
        const claimed = prev.monthBadges?.[month] || [];
        if (claimed.includes(key)) return prev;            // a second tap got here first
        if (cfg.rank <= paidSoFar(claimed).rank) return prev;
        wrote = true;
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...granted.map(p => ({ uid: makeUID(), ...p, buddySteps: 0, caughtDate: todayString(), onTeam: false, count: 1 }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...granted.map(p => p.dexId)])],
          freeEvolutionCredits: (prev.freeEvolutionCredits || 0) + owed.freeEvolutions,
          monthBadges: { ...(prev.monthBadges || {}), [month]: [...claimed, key] },
          monthBadgeHaul: {
            ...(prev.monthBadgeHaul || {}),
            [month]: {
              ...((prev.monthBadgeHaul || {})[month] || {}),
              [key]: {
                pokemon: granted.map(p => ({ name: p.name, tier: p.packTier, dexId: p.dexId })),
                freeEvolutions: owed.freeEvolutions,
              },
            },
          },
          challengeLog: [{ date: todayString(), type: `${key}Month`, tier: 'epic',
            outcome: `${cfg.title} — ${monthLabel(month)} — ${cfg.label}` }, ...(prev.challengeLog || [])],
        };
      });
      // a reward that is only free evolutions has no cards to turn over
      if (wrote && granted.length) setBadgeReveal({ key, month, cards: granted });
      else if (wrote) {
        setDeltaFlash(`${cfg.title} claimed — ${cfg.label}`);
        setTimeout(() => setDeltaFlash(null), 5000);
      }
    } finally {
      claimingRewardRef.current.delete(guard);
      setClaimingBadge(null);
    }
  };

  // ─── Home stat boxes: which six are shown ────────────────────────────
  const addHomeStat = id => setAppState(prev => {
    const list = prev.homeStats || HOME_STATS_DEFAULT;
    if (list.includes(id) || list.length >= HOME_STATS_MAX) return prev;
    return { ...prev, homeStats: [...list, id] };
  });
  const removeHomeStat = id => setAppState(prev => {
    const list = (prev.homeStats || HOME_STATS_DEFAULT).filter(x => x !== id);
    // the last one stays — an empty row of boxes is just a gap
    return list.length ? { ...prev, homeStats: list } : prev;
  });

  // ─── The day turning over while the tab is open ──────────────────────
  // The rollover that files todaySteps into stepHistory lives in loadState,
  // so it only runs on load. Left open past midnight the app keeps thinking
  // it is yesterday, and the next save overwrites yesterday's running total
  // before it was ever archived — a whole day of steps gone.
  //
  // Reloading rather than rolling over here on purpose: loadState also credits
  // the loan, charges debt-trap and fasting misses, rolls the monthly
  // challenge and resets water, packs and spendable steps. Half of that
  // reimplemented inline is how the two drift apart.
  const rolledRef = useRef(false);
  useEffect(() => {
    if (!appState?.todayDate) return;
    rolledRef.current = false;

    const check = () => {
      // strictly behind, not merely different: a corrupt future date would
      // otherwise never match and reload the page forever
      if (rolledRef.current || appState.todayDate >= todayString()) return;
      rolledRef.current = true;
      window.location.reload();
    };

    // fire a second past midnight rather than waiting for the next poll
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 1, 0);
    const atMidnight = setTimeout(check, midnight - now);

    // backstops: a sleeping machine runs no timers, and a suspended tab's
    // timers are throttled, so check on wake and on a slow poll too
    const poll = setInterval(check, 60000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    check();

    return () => {
      clearTimeout(atMidnight);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
    };
  }, [appState?.todayDate]);

  // ─── Midnight warning timer ──────────────────────────────────────────
  useEffect(() => {
    const check = () => {
      if (!appState || midnightChecked.current) return;
      const now = new Date();
      const h = now.getHours();
      const m = now.getMinutes();
      if (h === 23 && m >= 48 && appState.spendableSteps > 0) {
        setShowMidnight(true);
        midnightChecked.current = true;
      }
    };
    check();
    const id = setInterval(check, 60000);
    return () => clearInterval(id);
  }, [appState]);

  // ─── Pack expiry warning ─────────────────────────────────────────────
  useEffect(() => {
    const check = () => {
      if (!appState) return;
      const total = Object.values(appState.packInventory).reduce((a, b) => a + b, 0);
      if (total === 0) return;
      const h = new Date().getHours();
      if (h >= 23 && !packWarningChecked.current['11pm']) {
        packWarningChecked.current['11pm'] = true;
        setPackWarning('11pm');
      } else if (h >= 21 && h < 23 && !packWarningChecked.current['9pm']) {
        packWarningChecked.current['9pm'] = true;
        setPackWarning('9pm');
      }
    };
    check();
    const id = setInterval(check, 60000);
    return () => clearInterval(id);
  }, [appState]);

  // ─── Spendable steps 9 PM warning ───────────────────────────────────
  useEffect(() => {
    const check = () => {
      if (!appState || stepsWarningChecked.current) return;
      if ((appState.spendableSteps || 0) === 0) return;
      const h = new Date().getHours();
      if (h >= 21 && h < 23) {
        stepsWarningChecked.current = true;
        setStepsWarning(true);
      }
    };
    check();
    const id = setInterval(check, 60000);
    return () => clearInterval(id);
  }, [appState]);

  // ─── Egg hatch (fires when status flips to 'hatching') ──────────────

  // Fetch buddy's next evolution whenever buddy changes
  useEffect(() => {
    const buddyPoke = appState?.buddy ? appState.pokemon.find(p => p.uid === appState.buddy) : null;
    if (!buddyPoke) { setBuddyNextEvoId(null); return; }
    setBuddyNextEvoId(undefined);
    fetchEvoInfo(buddyPoke.dexId).then(info => {
      setBuddyNextEvoId(info.next);
      // the home ring prices off the Pokémon itself, so cache the answer there
      if (buddyPoke.hasPreEvo === undefined && info.hasPreEvo !== null) {
        setAppState(prev => ({
          ...prev,
          pokemon: prev.pokemon.map(p => p.uid === buddyPoke.uid ? { ...p, hasPreEvo: info.hasPreEvo } : p),
        }));
      }
    }).catch(() => setBuddyNextEvoId(null));
  }, [appState?.buddy, appState?.pokemon.find(p => p.uid === appState?.buddy)?.dexId]);

  // One-time init of wedding challenge start date/weight when weight is first logged
  useEffect(() => {
    if (!appState) return;
    const wc = appState.weddingChallenge;
    if (!wc || wc.startDate !== null) return;
    if (!appState.weight?.lastKg) return;
    setAppState(prev => ({
      ...prev,
      weddingChallenge: { ...prev.weddingChallenge, startDate: todayString(), startWeight: prev.weight.lastKg },
    }));
  }, [appState?.weddingChallenge?.startDate, appState?.weight?.lastKg]);

  // ─── Fanfare for anything new in the Pokédex ────────────────────────
  // Every path that grants a Pokémon already writes caughtDex, so watching the
  // list is the one place that cannot fall out of step with them.
  const dexSeenRef = useRef(null);
  const uidSeenRef = useRef(null);
  const dexBackfillRef = useRef(false);
  useEffect(() => {
    if (!appState) return;
    const ids = (appState.caughtDex || []).map(Number);
    const list = appState.pokemon || [];
    // what was already there at load is not news
    if (dexSeenRef.current === null) {
      dexSeenRef.current = new Set(ids);
      uidSeenRef.current = new Set(list.map(p => p.uid));
      return;
    }
    const freshDex = ids.filter(id => !dexSeenRef.current.has(id));
    const freshEntries = list.filter(p => !uidSeenRef.current.has(p.uid));
    freshDex.forEach(id => dexSeenRef.current.add(id));
    freshEntries.forEach(p => uidSeenRef.current.add(p.uid));
    // the backfill below re-adds Pokémon from years of history: absorb, don't celebrate
    if (dexBackfillRef.current) { dexBackfillRef.current = false; return; }
    if (freshDex.length === 0 && freshEntries.length === 0) return;

    const seen = new Set();
    const items = freshEntries.map(p => {
      seen.add(Number(p.dexId));
      return {
        key: p.uid,
        dexId: Number(p.dexId),
        name: p.name,
        sprite: p.sprite,
        packTier: p.packTier,
        isNew: freshDex.includes(Number(p.dexId)),
        stored: true,
      };
    });
    // an evolution rewrites a Pokémon in place: new to the Pokédex, but it was
    // already in the PC, so it gets the first line and not the second
    freshDex.filter(id => !seen.has(id)).forEach(id => {
      const owned = list.find(p => Number(p.dexId) === id);
      items.push({
        key: `dex-${id}`,
        dexId: id,
        name: owned?.name,
        sprite: owned?.sprite,
        packTier: owned?.packTier,
        isNew: true,
        stored: false,
      });
    });
    setDexUnlocks(q => [...q, ...items.filter(it => !q.some(x => x.key === it.key))]);
  }, [appState?.caughtDex, appState?.pokemon]);

  // ─── Backfill caughtDex from the evolution log ──────────────────────
  // Evolutions before the caughtDex fix only recorded the evolved form, so the
  // pre-evolution vanished from the Pokédex. The log still holds both names, so
  // resolve them against the dex name list and re-add anything missing.
  useEffect(() => {
    if (!appState) return;
    if ((appState.evolutionLog || []).length === 0) return;
    let cancelled = false;
    loadPokedexNames().then(map => {
      if (cancelled) return;
      const nameToId = new Map();
      Object.entries(map).forEach(([id, n]) => nameToId.set(String(n).toLowerCase(), Number(id)));
      setAppState(prev => {
        const have = new Set((prev.caughtDex || []).map(Number));
        const added = [];
        (prev.evolutionLog || []).forEach(e => {
          [e.from, e.to].forEach(n => {
            if (!n) return;
            const id = nameToId.get(String(n).toLowerCase());
            if (id && !have.has(id)) { have.add(id); added.push(id); }
          });
        });
        if (added.length === 0) return prev;
        dexBackfillRef.current = true;
        return { ...prev, caughtDex: [...(prev.caughtDex || []).map(Number), ...added] };
      });
    });
    return () => { cancelled = true; };
  }, [appState?.evolutionLog?.length]);

  // ─── Derived state ──────────────────────────────────────────────────
  const team = appState ? appState.pokemon.filter(p => p.onTeam).map(p => p.uid) : [];
  const teamPokemon = appState ? appState.pokemon.filter(p => p.onTeam) : [];
  const storagePokemon = appState ? appState.pokemon.filter(p => !p.onTeam) : [];


  // ─── Level helpers ──────────────────────────────────────────────────
  const collectorLevel = appState ? getCollectorLevel(appState.totalStepsWalked) : 1;

  // ─── Check vault milestones (sequential — advances through list, resets vault on each claim) ──
  const checkVaultMilestones = useCallback((vaultBalance, packInventory, pendingStarters, idx) => {
    const ms = STARTER_MILESTONES[idx];
    if (!ms || vaultBalance < ms.threshold) {
      return { newPacks: packInventory, resetVault: vaultBalance, newPendingStarters: pendingStarters, newIdx: idx };
    }
    let newPacks = { ...packInventory };
    let newPendingStarters = [...(pendingStarters || [])];
    if (ms.reward === 'starter') {
      newPendingStarters = [...newPendingStarters, ms.region];
    } else {
      newPacks = { ...newPacks, [ms.reward]: (newPacks[ms.reward] || 0) + 1 };
    }
    return { newPacks, resetVault: 0, newPendingStarters, newIdx: Math.min(idx + 1, STARTER_MILESTONES.length) };
  }, []);

  // ─── Claim legendary/mythical vault milestone ─────────────────────────
  const handleClaimLegendaryMilestone = useCallback(async (ms) => {
    const milestoneKey = `legendary:${ms.steps}`;
    if ((appState.stepVault || 0) < ms.steps) return;
    if ((appState.claimedVaultMilestones || []).includes(milestoneKey)) return;
    if (claimingMilestonesRef.current.has(milestoneKey)) return;
    claimingMilestonesRef.current.add(milestoneKey);
    try {
      const poke = await fetchPokemonById(ms.dexId);
      setAppState(prev => {
        // re-check both against live state, not the stale closure above
        if ((prev.stepVault || 0) < ms.steps) return prev;
        if ((prev.claimedVaultMilestones || []).includes(milestoneKey)) return prev;
        return {
          ...prev,
          stepVault: (prev.stepVault || 0) - ms.steps,
          pokemon: [...prev.pokemon, { uid: makeUID(), ...poke, packTier: 'epic', buddySteps: 0, caughtDate: todayString(), onTeam: false, count: 1 }],
          caughtDex: [...new Set([...(prev.caughtDex || []), poke.dexId])],
          claimedVaultMilestones: [...(prev.claimedVaultMilestones || []), milestoneKey],
          challengeLog: [{ date: todayString(), type: 'milestone', tier: 'epic', outcome: `Vault milestone ${ms.steps.toLocaleString()} steps: ${poke.name} claimed!` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${poke.name} claimed!`);
      setTimeout(() => setDeltaFlash(null), 4000);
    } catch { /* silently fail */ }
    finally { claimingMilestonesRef.current.delete(milestoneKey); }
  }, [appState?.stepVault, appState?.claimedVaultMilestones]);

  // Same purchase as a legendary, but the Pokémon lands at its own tier
  // rather than always epic, so a Magikarp files under common.
  const handleClaimNonwild = useCallback(async (ms) => {
    const milestoneKey = `nonwild:${ms.dexId}`;
    if ((appState.stepVault || 0) < ms.steps) return;
    if ((appState.claimedVaultMilestones || []).includes(milestoneKey)) return;
    if (claimingMilestonesRef.current.has(milestoneKey)) return;
    claimingMilestonesRef.current.add(milestoneKey);
    try {
      const poke = await fetchPokemonById(ms.dexId);
      setAppState(prev => {
        // re-check against live state, not the stale closure above
        if ((prev.stepVault || 0) < ms.steps) return prev;
        if ((prev.claimedVaultMilestones || []).includes(milestoneKey)) return prev;
        return {
          ...prev,
          stepVault: (prev.stepVault || 0) - ms.steps,
          pokemon: [...prev.pokemon, { uid: makeUID(), ...poke, packTier: ms.tier, buddySteps: 0, caughtDate: todayString(), onTeam: false, count: 1 }],
          caughtDex: [...new Set([...(prev.caughtDex || []), poke.dexId])],
          claimedVaultMilestones: [...(prev.claimedVaultMilestones || []), milestoneKey],
          challengeLog: [{ date: todayString(), type: 'milestone', tier: ms.tier, outcome: `Vault exchange ${ms.steps.toLocaleString()} steps: ${poke.name} claimed!` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${poke.name} claimed!`);
      setTimeout(() => setDeltaFlash(null), 4000);
    } catch { /* silently fail */ }
    finally { claimingMilestonesRef.current.delete(milestoneKey); }
  }, [appState?.stepVault, appState?.claimedVaultMilestones]);

  // ─── Check achievements ─────────────────────────────────────────────
  const checkAchievements = useCallback((state) => {
    const ach = { ...state.achievements };
    if (state.pokemon.length > 0) ach.firstPokemon = true;
    const dexCounts = {};
    state.pokemon.forEach(p => { dexCounts[p.dexId] = (dexCounts[p.dexId] || 0) + 1; });
    if (Object.values(dexCounts).some(c => c > 1)) ach.firstDuplicate = true;
    if (state.pokemon.some(p => p.packTier === 'rare')) ach.firstRare = true;
    if (state.pokemon.some(p => p.packTier === 'epic')) ach.firstEpic = true;
    if (state.pokemon.some(p => p.packTier === 'legendary')) ach.firstLegendary = true;
    if (state.pokemon.filter(p => p.onTeam).length >= 6) ach.fullTeam = true;
    if (state.totalStepsWalked >= 100000) ach.steps100k = true;
    if (state.totalStepsWalked >= 500000) ach.steps500k = true;
    if (state.totalStepsWalked >= 1000000) ach.steps1m = true;
    return ach;
  }, []);

  // ─── Handle first launch ─────────────────────────────────────────────
  const handleLaunch = () => {
    const steps = parseInt(launchInput, 10);
    if (isNaN(steps) || steps < 0) return;
    const s = defaultState(steps);
    setAppState(s);
  };

  // ─── Save steps ──────────────────────────────────────────────────────
  const handleSaveSteps = () => {
    const newTotal = parseInt(stepInput, 10);
    if (isNaN(newTotal) || newTotal < 0) return;
    // Belt and braces for the watcher above: if the date has moved on, this
    // save would land on the wrong day and erase it. Reload and let loadState
    // archive it properly first.
    if (appState?.todayDate && appState.todayDate !== todayString()) {
      window.location.reload();
      return;
    }
    setAppState(prev => {
      const delta = Math.max(0, newTotal - prev.todaySteps);
      const newTodaySteps = newTotal;
      const newTotalWalked = prev.totalStepsWalked + delta;
      const newSpendable = prev.spendableSteps + delta;
      const newLevel = getCollectorLevel(newTotalWalked);
      const newAch = checkAchievements({ ...prev, totalStepsWalked: newTotalWalked });
      const isNewRecord = newTodaySteps > (prev.bestDay || 0);
      const newBestDay = isNewRecord ? newTodaySteps : (prev.bestDay || 0);
      const newBestDayDate = isNewRecord
        ? new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
        : (prev.bestDayDate || todayString());
      const todayStr = todayString();
      const d = new Date();
      d.setDate(d.getDate() - 1);
      const yesterdayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

      // ── Daily streak (any steps logged) ──────────────────────────────
      let newStreakDays = prev.streakDays || 0;
      let newBestStreak = prev.bestStreak || 0;
      let newLastStreakDate = prev.lastStreakDate || null;
      if (delta > 0 && newLastStreakDate !== todayStr) {
        newStreakDays = newLastStreakDate === yesterdayStr ? newStreakDays + 1 : 1;
        newBestStreak = Math.max(newBestStreak, newStreakDays);
        newLastStreakDate = todayStr;
      }

      // ── 10k streak ───────────────────────────────────────────────────
      let newStreak10k = prev.streak10k || 0;
      let newBestStreak10k = prev.bestStreak10k || 0;
      let newLastStreak10kDate = prev.lastStreak10kDate || null;
      if (newTodaySteps >= 10000 && newLastStreak10kDate !== todayStr) {
        newStreak10k = newLastStreak10kDate === yesterdayStr ? newStreak10k + 1 : 1;
        newBestStreak10k = Math.max(newBestStreak10k, newStreak10k);
        newLastStreak10kDate = todayStr;
      }

      // ── Buddy steps (per-Pokémon) ─────────────────────────────────────
      // A frozen buddy earns nothing. The old buddyFreeze penalty set a flag
      // nothing ever read, so the freeze had no effect at all.
      const buddyFrozen = prev.buddyFrozenUntil && todayStr <= prev.buddyFrozenUntil;
      let newPokemon = prev.buddy && delta > 0 && !buddyFrozen
        ? prev.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + delta } : p)
        : [...prev.pokemon];

      // ── Loan daily payment check ──────────────────────────────────────
      let newLoan = prev.loan;
      if (newLoan.status === 'active' && newTodaySteps >= LOAN_DAILY_REQ) {
        const today = todayString();
        if (newLoan.lastPaidDate !== today) {
          const newDays = newLoan.daysCompleted + 1;
          if (newDays >= LOAN_REPAY_DAYS) {
            // Loan paid off — Pokémon is permanently theirs
            newPokemon = newPokemon.map(p =>
              p.uid === newLoan.pokemonUid ? { ...p, isLoan: false } : p
            );
            newLoan = { index: newLoan.index + 1, status: 'locked', pokemon: null, pokemonUid: null, startDate: null, daysCompleted: 0, graceUsed: false, lastPaidDate: null, prevDefaulted: false };
            setDeltaFlash('🎉 Loan paid off! Pokémon is yours!');
            setTimeout(() => setDeltaFlash(null), 4000);
          } else {
            newLoan = { ...newLoan, daysCompleted: newDays, lastPaidDate: today };
          }
        }
      }

      // ── Day Care step accumulation ────────────────────────────────────
      let newDaycare = prev.daycare || initDaycare();
      let newPackInventory = { ...prev.packInventory };
      if (newDaycare.status === 'active' && delta > 0) {
        const newAccum = (newDaycare.stepsAccumulated || 0) + delta;
        const daysElapsed = daysBetween(newDaycare.startDate, todayString());
        if (newAccum >= 50000) {
          newPackInventory = { ...newPackInventory, rare: newPackInventory.rare + 1 };
          newDaycare = initDaycare();
          setDeltaFlash('🎉 Day Care complete! Got a Rare Pack!');
          setTimeout(() => setDeltaFlash(null), 4000);
        } else if (daysElapsed >= 10) {
          newDaycare = { ...newDaycare, status: 'cooldown', cooldownUntil: addDays(todayString(), 3) };
        } else {
          newDaycare = { ...newDaycare, stepsAccumulated: newAccum };
        }
      }

      // ── Debt Trap daily payment ────────────────────────────────────────
      let completedDTLog = null;
      let newDT = prev.debtTrap;
      if (newDT?.status === 'active' && newTodaySteps >= newDT.dailyTarget) {
        const dtToday = todayString();
        if (newDT.lastPaidDate !== dtToday) {
          const newDaysCompleted = newDT.daysCompleted + 1;
          const totalRequired = newDT.duration + Math.ceil(newDT.daysCompounded);
          if (newDaysCompleted >= totalRequired) {
            // COMPLETED — release collateral, companion becomes permanent
            newPokemon = newPokemon.map(p => {
              if (p.uid === newDT.collateralUid) return { ...p, isDTCollateral: false };
              if (p.uid === newDT.legendaryCompanionUid) return { ...p, isDTLoan: false };
              return p;
            });
            completedDTLog = { date: todayString(), type: 'debtTrap', tier: null, outcome: `Completed ${newDT.faction || 'Debt Trap'} deal in ${newDaysCompleted} days` };
            setDeltaFlash('🎉 Challenge complete! New deal generated.');
            setTimeout(() => setDeltaFlash(null), 4000);
            newDT = generateDebtTrap(newDT.index + 1, newDT.defaultCount);
          } else {
            newDT = { ...newDT, daysCompleted: newDaysCompleted, lastPaidDate: dtToday };
          }
        }
      }

      const next = {
        ...prev,
        todaySteps: newTodaySteps,
        spendableSteps: newSpendable,
        totalStepsWalked: newTotalWalked,
        collectorLevel: newLevel,
        achievements: newAch,
        bestDay: newBestDay,
        bestDayDate: newBestDayDate,
        loan: newLoan,
        debtTrap: newDT,
        daycare: newDaycare,
        packInventory: newPackInventory,
        pokemon: newPokemon,
        streakDays: newStreakDays,
        bestStreak: newBestStreak,
        lastStreakDate: newLastStreakDate,
        streak10k: newStreak10k,
        bestStreak10k: newBestStreak10k,
        lastStreak10kDate: newLastStreak10kDate,
        challengeLog: completedDTLog ? [completedDTLog, ...(prev.challengeLog || [])] : prev.challengeLog,
      };
      if (delta > 0) {
        setDeltaFlash(`+${fmtFull(delta)} new steps`);
        setTimeout(() => setDeltaFlash(null), 3000);
        // offer to bank them, pre-filled with what was just earned
        const frozen = prev.vaultFrozenUntil && Date.now() < prev.vaultFrozenUntil;
        if (!frozen) setPendingDeposit(String(delta));
      }
      return next;
    });
    setStepInput('');
  };

  // The prompt sits on the same screen as the pack buttons, so the balance
  // under it can fall while it is open. Follow it down rather than leaving a
  // number that can no longer be deposited.
  useEffect(() => {
    if (pendingDeposit === null) return;
    const max = appState?.spendableSteps || 0;
    if (max <= 0) { setPendingDeposit(null); return; }
    if ((parseInt(pendingDeposit, 10) || 0) > max) setPendingDeposit(String(max));
  }, [appState?.spendableSteps]);

  // deposit a specific amount of spendable steps, not the whole balance
  const handleDepositAmount = (amount) => {
    setAppState(prev => {
      if (prev.vaultFrozenUntil && Date.now() < prev.vaultFrozenUntil) return prev;
      const n = Math.min(Math.max(0, parseInt(amount, 10) || 0), prev.spendableSteps || 0);
      if (n <= 0) return prev;
      return {
        ...prev,
        spendableSteps: prev.spendableSteps - n,
        stepVault: (prev.stepVault || 0) + n,
        lifetimeVaultDeposits: (prev.lifetimeVaultDeposits || 0) + n,
      };
    });
    setPendingDeposit(null);
  };

  // ─── Start Day Care ──────────────────────────────────────────────────
  const handleStartDaycare = useCallback(async () => {
    if (startingDaycare) return;
    setStartingDaycare(true);
    try {
      const dexId = DAYCARE_POOL[Math.floor(Math.random() * DAYCARE_POOL.length)];
      const poke = await fetchPokemonById(dexId);
      setAppState(prev => {
        if (prev.daycare?.status !== 'available') return prev;
        return {
          ...prev,
          daycare: {
            status: 'active',
            pokemon: poke,
            startDate: todayString(),
            stepsAccumulated: 0,
            cooldownUntil: null,
          },
        };
      });
    } catch {
      // silently ignore — user can retry
    } finally {
      setStartingDaycare(false);
    }
  }, [startingDaycare]);

  // ─── Edit spendable directly ─────────────────────────────────────────
  const handleSpendableEdit = () => {
    setSpendableEditVal(String(appState.spendableSteps || 0));
    setEditingSpendable(true);
  };

  const handleSpendableSave = () => {
    const val = parseInt(spendableEditVal, 10);
    if (!isNaN(val) && val >= 0) {
      setAppState(prev => ({ ...prev, spendableSteps: val }));
    }
    setEditingSpendable(false);
    setSpendableEditVal('');
  };

  // ─── Take loan ───────────────────────────────────────────────────────
  const handleTakeLoan = async () => {
    setTakingLoan(true);
    try {
      const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
      const id = pickFromPool('epic', ownedDexIds);
      const poke = await fetchPokemonById(id);
      const uid = makeUID();
      setAppState(prev => {
        const alreadyPaid = prev.todaySteps >= LOAN_DAILY_REQ;
        return {
          ...prev,
          pokemon: [...prev.pokemon, {
            uid,
            ...poke,
            packTier: 'epic',
            slot: 'storage',
            xp: 0,
            level: 1,
            isLoan: true,
            caughtDate: todayString(),
          }],
          loan: {
            ...prev.loan,
            status: 'active',
            pokemon: poke,
            pokemonUid: uid,
            startDate: todayString(),
            daysCompleted: alreadyPaid ? 1 : 0,
            graceUsed: false,
            lastPaidDate: alreadyPaid ? todayString() : null,
          },
        };
      });
    } catch {
      // fetchPokemonById failed — silently ignore, user can retry
    }
    setTakingLoan(false);
  };

  // ─── Accept Debt Trap ────────────────────────────────────────────────
  const handleAcceptDebtTrap = async (collateralUid) => {
    if (!appState?.debtTrap || appState.debtTrap.status !== 'available' || !collateralUid) return;
    setAcceptingDT(true);
    let legendaryPoke = null;
    let legendaryCompanionUid = null;
    try {
      if (appState.debtTrap.hasLegendaryCompanion) {
        // legendaries are never granted as rewards — the companion comes from the epic pool
        const pool = POOLS.epic;
        const unowned = pool.filter(id => !appState.pokemon.find(p => p.dexId === id));
        const src = unowned.length > 0 ? unowned : pool;
        const id = src[Math.floor(Math.random() * src.length)];
        legendaryPoke = await fetchPokemonById(id);
        legendaryCompanionUid = makeUID();
      }
    } catch {}
    setAppState(prev => {
      const dt = prev.debtTrap;
      const newPacks = { ...prev.packInventory };
      ['common','rare','epic'].forEach(tier => {
        if (dt.reward[tier] > 0) newPacks[tier] = (newPacks[tier] || 0) + dt.reward[tier];
      });
      let newPokemon = prev.pokemon.map(p =>
        p.uid === collateralUid ? { ...p, isDTCollateral: true } : p
      );
      if (legendaryPoke && legendaryCompanionUid) {
        newPokemon = [...newPokemon, {
          uid: legendaryCompanionUid,
          dexId: legendaryPoke.dexId,
          name: legendaryPoke.name,
          sprite: legendaryPoke.sprite,
          types: legendaryPoke.types,
          timesEvolved: 0,
          location: 'Debt Trap Companion',
          packTier: 'epic',
          caughtDate: todayString(),
          onTeam: false,
          isDTLoan: true,
        }];
      }
      const todayAlreadyMet = (prev.todaySteps || 0) >= dt.dailyTarget;
      return {
        ...prev,
        packInventory: newPacks,
        stepVault: prev.stepVault + dt.reward.vaultBonus,
        pokemon: newPokemon,
        debtTrap: {
          ...dt,
          status: 'active',
          collateralUid,
          legendaryCompanionUid,
          startDate: todayString(),
          daysCompleted: todayAlreadyMet ? 1 : 0,
          lastPaidDate: todayAlreadyMet ? todayString() : null,
        },
      };
    });
    setSelectedCollateral(null);
    setAcceptingDT(false);
  };

  // ─── Claim egg — instant hatch ───────────────────────────────────────
  const handleClaimEgg = () => {
    if ((appState?.stepVault || 0) < EGG_BASE) return;
    const tier = eggTier(appState.egg?.index || 0);
    setEggOpening(tier);
    setAppState(prev => {
      // re-check against live state — the vault may have been spent meanwhile
      if ((prev.stepVault || 0) < EGG_BASE) return prev;
      return {
        ...prev,
        stepVault: prev.stepVault - EGG_BASE,
        egg: { ...initEgg(prev.lifetimeVaultDeposits || 0), index: (prev.egg.index || 0) + 1 },
      };
    });
  };

  // ─── Unlock pack ─────────────────────────────────────────────────────
  const handleUnlockPack = (tier) => {
    const cost = PACK_COSTS[tier];
    setAppState(prev => {
      if (prev.spendableSteps < cost) return prev;
      return {
        ...prev,
        spendableSteps: prev.spendableSteps - cost,
        packInventory: { ...prev.packInventory, [tier]: prev.packInventory[tier] + 1 },
      };
    });
  };

  // ─── Deposit to vault ────────────────────────────────────────────────
  const handleDepositAll = () => {
    setAppState(prev => {
      if (prev.spendableSteps <= 0) return prev;
      if (prev.vaultFrozenUntil && Date.now() < prev.vaultFrozenUntil) return prev;
      const deposit = prev.spendableSteps;
      const newVault = prev.stepVault + deposit;
      const newLifetime = prev.lifetimeVaultDeposits + deposit;
      // egg availability is derived from the vault balance, nothing to flip here
      const newEgg = prev.egg;
      return {
        ...prev,
        spendableSteps: 0,
        stepVault: newVault,
        lifetimeVaultDeposits: newLifetime,
        egg: newEgg,
      };
    });
  };

  // ─── Claim a vault milestone reward ──────────────────────────────────
  const handleClaimVaultMilestone = async (ms) => {
    if ((appState.stepVault || 0) < ms.threshold) return;
    const milestoneKey = ms.reward === 'starter' ? `starter:${ms.starter}`
      : ms.reward === 'gym' ? `gym:${ms.trainer}`
      : `elite:${ms.trainer}`;
    if ((appState.claimedVaultMilestones || []).includes(milestoneKey)) return;
    // the guards above read a stale closure and there is an await before the
    // write, so without this a double tap claims twice and double-deducts
    if (claimingMilestonesRef.current.has(milestoneKey)) return;
    claimingMilestonesRef.current.add(milestoneKey);

    try {
    if (ms.reward === 'starter') {
      const poke = await fetchPokemonById(ms.starter.toLowerCase());
      setAppState(prev => {
        // re-check against live state — this is the only atomic place to do it
        if ((prev.stepVault || 0) < ms.threshold) return prev;
        if ((prev.claimedVaultMilestones || []).includes(milestoneKey)) return prev;
        // the PC holds Pokémon, not species: a second Larvitar is its own entry,
        // with its own buddy steps and its own evolution
        const updatedPokemon = [...prev.pokemon, { uid: makeUID(), ...poke, packTier: 'common', buddySteps: 0, caughtDate: todayString(), onTeam: false }];
        return {
          ...prev,
          stepVault: (prev.stepVault || 0) - ms.threshold,
          claimedVaultMilestones: [...(prev.claimedVaultMilestones || []), milestoneKey],
          pokemon: updatedPokemon,
          caughtDex: [...new Set([...(prev.caughtDex || []), poke.dexId])],
          challengeLog: [{ date: todayString(), type: 'milestone', tier: 'common', outcome: `Claimed ${ms.starter} (${ms.region} starter)` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${ms.starter} joined your team!`);
    } else {
      const packTier = ms.reward === 'gym' ? 'rare' : 'epic';
      try {
        const toSlug = name => name.toLowerCase().replace(/['.]/g, '').replace(/ /g, '-');
        const uniqueNames = [...new Set(ms.team)];
        const fetched = {};
        await Promise.all(uniqueNames.map(async name => { fetched[name] = await fetchPokemonById(toSlug(name)); }));
        const fetchedTeam = ms.team.map(name => fetched[name]).filter(Boolean);
        setMilestoneReveal({
          trainer: ms.trainer,
          region: ms.region,
          role: ms.role,
          fetchedTeam,
          packTier,
          milestoneKey,
          threshold: ms.threshold,
        });
      } catch { setDeltaFlash('Failed to fetch team. Try again.'); setTimeout(() => setDeltaFlash(null), 3000); }
      return;
    }
    setTimeout(() => setDeltaFlash(null), 4000);
    } finally {
      claimingMilestonesRef.current.delete(milestoneKey);
    }
  };

  // ─── Confirm milestone team reveal → add Pokémon to collection ───────
  const handleConfirmMilestoneReveal = () => {
    if (!milestoneReveal) return;
    const { fetchedTeam, packTier, milestoneKey, threshold, trainer } = milestoneReveal;
    setAppState(prev => {
      // a trainer's team lands whole — a species already in the PC gets a second
      // entry rather than a counter, so each copy can be a buddy and evolve
      const updatedPokemon = [
        ...prev.pokemon,
        ...fetchedTeam.map(p => ({ uid: makeUID(), ...p, packTier, buddySteps: 0, caughtDate: todayString(), onTeam: false })),
      ];
      return {
        ...prev,
        stepVault: (prev.stepVault || 0) - threshold,
        claimedVaultMilestones: [...(prev.claimedVaultMilestones || []), milestoneKey],
        pokemon: updatedPokemon,
        caughtDex: [...new Set([...(prev.caughtDex || []), ...updatedPokemon.map(pk => pk.dexId)])],
        challengeLog: [{ date: todayString(), type: 'milestone', tier: packTier, outcome: `Claimed Team ${trainer} — ${fetchedTeam.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
      };
    });
    setMilestoneReveal(null);
    setDeltaFlash(`Team ${trainer} added to your collection!`);
    setTimeout(() => setDeltaFlash(null), 4000);
  };

  // ─── Open pack (start pack screen) ───────────────────────────────────
  const handleOpenPack = (tier) => {
    if (!appState || appState.packInventory[tier] <= 0) return;
    setPackOpening(tier);
  };

  // ─── Catch Pokémon from pack ─────────────────────────────────────────
  const handleCatch = async (fetched) => {
    const tier = packOpening || eggOpening || 'common'; // capture before clearing
    const isEgg = !!eggOpening;
    setPackOpening(null);
    setEggOpening(null);
    const caughtEvo = await fetchEvoInfo(fetched.dexId).catch(() => ({ next: null, hasPreEvo: null }));
    const nextEvoDexId = caughtEvo.next ?? null;
    setAppState(prev => {
      const newPoke = {
        uid: makeUID(),
        dexId: fetched.dexId,
        name: fetched.name,
        sprite: fetched.sprite,
        types: fetched.types,
        timesEvolved: 0,
        location: 'Unknown',
        packTier: tier,
        caughtDate: todayString(),
        onTeam: false,
        buddySteps: 0,
        nextEvoDexId,
        hasPreEvo: caughtEvo.hasPreEvo,
      };
      const newPokemon = [...prev.pokemon, newPoke];
      const newAch = checkAchievements({ ...prev, pokemon: newPokemon });
      const newCaughtDex = prev.caughtDex?.includes(fetched.dexId)
        ? prev.caughtDex
        : [...(prev.caughtDex || []), fetched.dexId];
      return {
        ...prev,
        pokemon: newPokemon,
        achievements: newAch,
        packInventory: isEgg ? prev.packInventory : { ...prev.packInventory, [newPoke.packTier]: prev.packInventory[newPoke.packTier] - 1 },
        caughtDex: newCaughtDex,
        evolutionLog: isEgg
          ? [{ date: todayString(), from: 'Egg', to: fetched.name, method: 'egg' }, ...(prev.evolutionLog || [])]
          : prev.evolutionLog,
      };
    });
  };

  // ─── Add to team ─────────────────────────────────────────────────────
  const handleAddTeam = (uid) => {
    setAppState(prev => {
      if (prev.pokemon.filter(p => p.onTeam).length >= 6) return prev;
      const newPokemon = prev.pokemon.map(p =>
        p.uid === uid ? { ...p, onTeam: true } : p
      );
      const newAch = checkAchievements({ ...prev, pokemon: newPokemon });
      return { ...prev, pokemon: newPokemon, achievements: newAch };
    });
  };

  // ─── Remove from team ────────────────────────────────────────────────
  const handleRemoveTeam = (uid) => {
    setAppState(prev => ({
      ...prev,
      pokemon: prev.pokemon.map(p => p.uid === uid ? { ...p, onTeam: false } : p),
    }));
  };

  // ─── Evolve Pokémon ──────────────────────────────────────────────────
  // `free` spends a credit instead of vault steps. Same evolution either way,
  // so the two paths share everything below the payment.
  const handleEvolve = async (uid, free = false) => {
    if (evolving) return;
    const poke = appState.pokemon.find(p => p.uid === uid);
    if (!poke) return;
    const timesEvolved = poke.timesEvolved || 0;
    if (timesEvolved >= 2) return;
    if (free && (appState.freeEvolutionCredits || 0) < 1) return;

    setEvolving(uid);
    try {
      const info = await fetchEvoInfo(poke.dexId);
      const nextId = info.next;
      if (!nextId) { setEvolving(null); return; }
      // price off the freshly-walked chain rather than the cache
      const cost = free ? 0 : evolveCostFor({ ...poke, hasPreEvo: info.hasPreEvo ?? poke.hasPreEvo });
      if (!free && appState.stepVault < cost) { setEvolving(null); return; }
      const [evolved, nextInfo] = await Promise.all([
        fetchPokemonById(nextId),
        fetchEvoInfo(nextId).catch(() => ({ next: null })),
      ]);
      const nextEvoDexId = nextInfo.next ?? null;
      setAppState(prev => {
        // re-check against live state, not the stale closure above
        if (free ? (prev.freeEvolutionCredits || 0) < 1 : prev.stepVault < cost) return prev;
        return {
          ...prev,
          stepVault: prev.stepVault - cost,
          freeEvolutionCredits: free ? (prev.freeEvolutionCredits || 0) - 1 : (prev.freeEvolutionCredits || 0),
          pokemon: prev.pokemon.map(p =>
            p.uid === uid
              ? { ...p, dexId: evolved.dexId, name: evolved.name, sprite: evolved.sprite, types: evolved.types, timesEvolved: timesEvolved + 1, buddySteps: 0, nextEvoDexId, hasPreEvo: true }
              : p
          ),
          evolutionLog: [{ date: todayString(), from: poke.name, to: evolved.name, method: free ? 'free' : 'vault' }, ...(prev.evolutionLog || [])],
          caughtDex: [...new Set([...(prev.caughtDex || []), poke.dexId, evolved.dexId])],
        };
      });
      setDetailPokemon(prev => prev?.uid === uid
        ? { ...prev, dexId: evolved.dexId, name: evolved.name, sprite: evolved.sprite, types: evolved.types, timesEvolved: timesEvolved + 1, buddySteps: 0, nextEvoDexId, hasPreEvo: true }
        : prev
      );
    } catch { /* silently fail */ }
    setEvolving(null);
  };

  // ─── Shop: buy a boost, aim it, and let a pack spend it ──────────────
  const handleBuyBoost = (item) => {
    setAppState(prev => {
      // re-check against live state, not the render that drew the button
      if ((prev.stepVault || 0) < item.steps) return prev;
      return {
        ...prev,
        stepVault: prev.stepVault - item.steps,
        boostInventory: { ...(prev.boostInventory || {}), [item.id]: ((prev.boostInventory || {})[item.id] || 0) + 1 },
      };
    });
    setDeltaFlash(`${item.name} bought — aim it from the Pokédex`);
    setTimeout(() => setDeltaFlash(null), 3500);
  };

  // Aiming moves the item out of the bag onto a Pokémon. Any number can be
  // aimed at once; a second boost on the same Pokémon replaces the first and
  // returns it to the bag, so nothing is ever lost by changing your mind.
  const handleAimBoost = (itemId, dexId) => {
    const item = shopItem(itemId);
    if (!item) return;
    // the tier has to match, which also keeps legendaries out: no boost is sold
    // for them, so none can ever be aimed at one
    if (poolTierOf(dexId) !== item.tier) return;
    const id = Number(dexId);
    setAppState(prev => {
      const bag = { ...(prev.boostInventory || {}) };
      if ((bag[itemId] || 0) < 1) return prev;
      bag[itemId] -= 1;
      if (bag[itemId] === 0) delete bag[itemId];
      const aims = (prev.activeBoosts || []).filter(a => {
        if (Number(a.dexId) !== id) return true;
        const backId = `${a.tier}:${a.grade}`;
        bag[backId] = (bag[backId] || 0) + 1;
        return false;
      });
      return {
        ...prev,
        boostInventory: bag,
        activeBoosts: [...aims, { tier: item.tier, dexId: id, grade: item.grade }],
      };
    });
    setBoostTarget(null);
  };

  const handleUnaimBoost = (dexId) => {
    const id = Number(dexId);
    setAppState(prev => {
      const was = (prev.activeBoosts || []).find(a => Number(a.dexId) === id);
      if (!was) return prev;
      const backId = `${was.tier}:${was.grade}`;
      return {
        ...prev,
        boostInventory: { ...(prev.boostInventory || {}), [backId]: ((prev.boostInventory || {})[backId] || 0) + 1 },
        activeBoosts: (prev.activeBoosts || []).filter(a => Number(a.dexId) !== id),
      };
    });
  };

  // ─── Split evolution: pay the vault to choose which way it goes ──────
  // Unlike handleEvolve, which always takes evolves_to[0], this one is told
  // which species to become. The Pokémon is consumed, as any evolution is.
  const handleSplitEvolve = async (cfg, choice) => {
    if (evolving) return;
    const poke = (appState.pokemon || []).find(p => Number(p.dexId) === cfg.dexId);
    if (!poke) return;
    if ((appState.stepVault || 0) < cfg.steps) return;
    setEvolving(poke.uid);
    try {
      const [evolved, nextInfo] = await Promise.all([
        fetchPokemonById(choice.dexId),
        fetchEvoInfo(choice.dexId).catch(() => ({ next: null, hasPreEvo: true })),
      ]);
      setAppState(prev => {
        // re-check against live state — the vault may have been spent meanwhile
        if ((prev.stepVault || 0) < cfg.steps) return prev;
        if (!prev.pokemon.some(p => p.uid === poke.uid)) return prev;
        return {
          ...prev,
          stepVault: prev.stepVault - cfg.steps,
          pokemon: prev.pokemon.map(p => p.uid === poke.uid
            ? { ...p, dexId: evolved.dexId, name: evolved.name, sprite: evolved.sprite, types: evolved.types,
                timesEvolved: (p.timesEvolved || 0) + 1, buddySteps: 0,
                nextEvoDexId: nextInfo.next ?? null, hasPreEvo: true }
            : p),
          evolutionLog: [{ date: todayString(), from: poke.name, to: evolved.name, method: 'split' }, ...(prev.evolutionLog || [])],
          caughtDex: [...new Set([...(prev.caughtDex || []), Number(poke.dexId), evolved.dexId])],
          challengeLog: [{ date: todayString(), type: 'split', tier: null,
            outcome: `Split evolution — ${poke.name} → ${evolved.name} · ${cfg.steps.toLocaleString()} vault steps` },
            ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${poke.name} evolved into ${evolved.name}!`);
      setTimeout(() => setDeltaFlash(null), 4000);
    } catch { /* network — leave the vault alone */ }
    setEvolving(null);
  };

  // ─── Close all icon panels ───────────────────────────────────────────
  const closeAllPanels = () => {
    setShowVaultPanel(false);
    setShowMyPokemonPanel(false);
    setShowSystemsPanel(false);
    setShowStepsHistoryPanel(false);
    setShowWifeChallengePanel(false);
  };

  // ─── Set / unset buddy ────────────────────────────────────────────────
  const handleSetBuddy = (uid) => {
    setAppState(prev => ({ ...prev, buddy: prev.buddy === uid ? null : uid }));
  };

  // Moves every stranded step onto one Pokémon. The sources are zeroed in the
  // same update, so this cannot be run twice for the same steps.
  const handleCarryStrandedSteps = (uid) => {
    setAppState(prev => {
      const { from, total } = strandedSteps(prev.pokemon, uid);
      if (!total) return prev;   // nothing stranded, or only on the target itself
      const ids = new Set(from.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.map(p =>
          ids.has(p.uid) ? { ...p, buddySteps: 0 }
          : p.uid === uid ? { ...p, buddySteps: (p.buddySteps || 0) + total }
          : p),
        challengeLog: [{ date: todayString(), type: 'milestone', tier: null,
          outcome: `Carried ${total.toLocaleString()} stranded steps from ${from.length} maxed Pokémon` },
          ...(prev.challengeLog || [])],
      };
    });
    setDeltaFlash('Stranded steps carried over');
    setTimeout(() => setDeltaFlash(null), 3500);
  };

  const handleStrandedToVault = () => {
    setAppState(prev => {
      const { from, total } = strandedSteps(prev.pokemon, null);
      if (!total) return prev;
      const ids = new Set(from.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.map(p => (ids.has(p.uid) ? { ...p, buddySteps: 0 } : p)),
        stepVault: (prev.stepVault || 0) + total,
        challengeLog: [{ date: todayString(), type: 'milestone', tier: null,
          outcome: `Banked ${total.toLocaleString()} stranded steps from ${from.length} maxed Pokémon into the vault` },
          ...(prev.challengeLog || [])],
      };
    });
    setDeltaFlash('Stranded steps banked to the vault');
    setTimeout(() => setDeltaFlash(null), 3500);
  };

  // ─── Evolve buddy via 50k buddy steps ────────────────────────────────
  const handleBuddyEvolve = async () => {
    if (!appState?.buddy || evolving) return;
    const poke = appState.pokemon.find(p => p.uid === appState.buddy);
    if (!poke) return;
    setEvolving(appState.buddy);
    try {
      const info = await fetchEvoInfo(poke.dexId);
      if (!info.next) {
        setDeltaFlash(`${poke.name} has no further evolution`);
        setTimeout(() => setDeltaFlash(null), 3000);
        setEvolving(null);
        return;
      }
      const nextId = info.next;
      // price off the freshly-walked chain rather than the cache
      const evolveCost = evolveCostFor({ ...poke, hasPreEvo: info.hasPreEvo ?? poke.hasPreEvo });
      if ((poke.buddySteps || 0) < evolveCost) { setEvolving(null); return; }
      const [evolved, nextInfo] = await Promise.all([fetchPokemonById(nextId), fetchEvoInfo(nextId).catch(() => ({ next: null }))]);
      const nextEvoDexId = nextInfo.next ?? null;
      setAppState(prev => ({
        ...prev,
        pokemon: prev.pokemon.map(p =>
          p.uid === prev.buddy
            ? { ...p, dexId: evolved.dexId, name: evolved.name, sprite: evolved.sprite, types: evolved.types, timesEvolved: (p.timesEvolved || 0) + 1, buddySteps: (p.buddySteps || 0) - evolveCost, nextEvoDexId, hasPreEvo: true }
            : p
        ),
        evolutionLog: [{ date: todayString(), from: poke.name, to: evolved.name, method: 'buddy' }, ...(prev.evolutionLog || [])],
        caughtDex: prev.caughtDex?.includes(evolved.dexId) ? prev.caughtDex : [...(prev.caughtDex || []), evolved.dexId],
      }));
      setDeltaFlash(`✨ ${poke.name} evolved into ${evolved.name}!`);
      setTimeout(() => setDeltaFlash(null), 4000);
    } catch {}
    setEvolving(null);
  };

  // ─── Fasting Challenge handlers ──────────────────────────────────────
  const handleGenerateFasting = (tier) => {
    const challenge = generateFastingChallenge(tier);
    setFastingPending({ tier, ...challenge });
    setFastingPickedPoke(null);
  };

  const handleAcceptFasting = () => {
    if (!fastingPending) return;
    setAppState(prev => ({
      ...prev,
      fasting: {
        ...prev.fasting,
        active: {
          ...fastingPending,
          startDate: todayString(),
          fastsCompleted: 0,
          missedDays: 0,
          lastLogDate: null,
          status: 'running',
        },
      },
    }));
    setFastingPending(null);
  };

  const handleLogFast = (date = todayString()) => {
    setAppState(prev => {
      const fa = prev.fasting?.active;
      if (!fa || fa.status !== 'running') return prev;
      if (fa.lastLogDate === date) return prev;
      const newCompleted = fa.fastsCompleted + 1;
      const done = newCompleted >= fa.days;
      return {
        ...prev,
        fasting: {
          ...prev.fasting,
          active: { ...fa, fastsCompleted: newCompleted, lastLogDate: date, status: done ? 'rewarding' : 'running' },
        },
      };
    });
  };

  const handleClaimFastingReward = (pickedUid) => {
    setAppState(prev => {
      const fa = prev.fasting?.active;
      if (!fa || fa.status !== 'rewarding') return prev;
      let next = { ...prev };

      const applyPack = (s, t, count) => ({ ...s, packInventory: { ...s.packInventory, [t]: (s.packInventory[t] || 0) + count } });

      const reward = fa.reward;
      if (reward.type === 'pack') {
        next = applyPack(next, reward.packTier, reward.count);
      } else if (reward.type === 'buddySteps') {
        const targetUid = pickedUid || next.buddy;
        if (targetUid) {
          next = { ...next, buddy: targetUid, pokemon: next.pokemon.map(p => p.uid === targetUid ? { ...p, buddySteps: (p.buddySteps || 0) + reward.amount } : p) };
        }
      }

      // Hard tier no-grace bonus
      if (fa.tier === 'hard' && fa.bonusReward && (fa.missedDays || 0) === 0) {
        const bonus = fa.bonusReward;
        Object.entries(bonus.packs).forEach(([t, count]) => { next = applyPack(next, t, count); });
        next = { ...next, freeEvolutionCredits: (next.freeEvolutionCredits || 0) + bonus.freeEvolutions };
      }

      const tier = fa.tier;
      const completedTiers = prev.fasting.completedTiers.includes(tier)
        ? prev.fasting.completedTiers
        : [...prev.fasting.completedTiers, tier];
      const tierOrder = ['easy', 'medium', 'hard'];
      const nextTierIdx = tierOrder.indexOf(tier) + 1;
      const unlockedTiers = nextTierIdx < tierOrder.length && !prev.fasting.unlockedTiers.includes(tierOrder[nextTierIdx])
        ? [...prev.fasting.unlockedTiers, tierOrder[nextTierIdx]]
        : prev.fasting.unlockedTiers;

      return {
        ...next,
        challengeLog: [{ date: todayString(), type: 'fasting', tier: fa.tier, outcome: reward.label }, ...(prev.challengeLog || [])],
        fasting: {
          ...next.fasting,
          active: { ...fa, status: 'done' },
          completedTiers,
          unlockedTiers,
        },
      };
    });
    setFastingPickedPoke(null);
  };

  const handleFreeEvolve = async (uid) => {
    if (freeEvolving || !uid) return;
    const poke = appState.pokemon.find(p => p.uid === uid);
    if (!poke) return;
    setFreeEvolving(true);
    try {
      const nextId = await fetchEvolution(poke.dexId);
      if (!nextId) {
        setFreeEvolving(false);
        setFastingPickedPoke(null);
        setDeltaFlash("⚠ That Pokémon can't evolve further — pick another!");
        setTimeout(() => setDeltaFlash(null), 3000);
        return;
      }
      const [evolved, nextNextId] = await Promise.all([fetchPokemonById(nextId), fetchEvolution(nextId).catch(() => null)]);
      const nextEvoDexId = nextNextId ?? null;
      setAppState(prev => {
        const fa = prev.fasting?.active;
        return {
          ...prev,
          pokemon: prev.pokemon.map(p =>
            p.uid === uid
              ? { ...p, dexId: evolved.dexId, name: evolved.name, sprite: evolved.sprite, types: evolved.types, timesEvolved: (p.timesEvolved || 0) + 1, nextEvoDexId, hasPreEvo: true }
              : p
          ),
          evolutionLog: [{ date: todayString(), from: poke.name, to: evolved.name, method: 'fasting' }, ...(prev.evolutionLog || [])],
          caughtDex: [...new Set([...(prev.caughtDex || []), poke.dexId, evolved.dexId])],
          fasting: {
            ...prev.fasting,
            active: fa ? { ...fa, status: 'done' } : fa,
            completedTiers: fa && !prev.fasting.completedTiers.includes(fa.tier) ? [...prev.fasting.completedTiers, fa.tier] : prev.fasting.completedTiers,
            unlockedTiers: (() => {
              if (!fa) return prev.fasting.unlockedTiers;
              const tierOrder = ['easy', 'medium', 'hard'];
              const nextTierIdx = tierOrder.indexOf(fa.tier) + 1;
              return nextTierIdx < tierOrder.length && !prev.fasting.unlockedTiers.includes(tierOrder[nextTierIdx])
                ? [...prev.fasting.unlockedTiers, tierOrder[nextTierIdx]]
                : prev.fasting.unlockedTiers;
            })(),
          },
        };
      });
      setDeltaFlash(`✨ ${poke.name} evolved into ${evolved.name}! (Fasting reward)`);
      setTimeout(() => setDeltaFlash(null), 4000);
    } catch {}
    setFreeEvolving(false);
    setFastingPickedPoke(null);
  };

  const handleDismissFastingResult = () => {
    setAppState(prev => ({
      ...prev,
      fasting: { ...prev.fasting, active: null },
    }));
    setFastingPickedPoke(null);
  };

  // ─── Sugar Control handlers ───────────────────────────────────────────
  const handleGenerateSugar = (tier) => {
    const challenge = generateSugarChallenge(tier);
    const reward = generateSugarReward(tier);
    const penalty = generateSugarPenalty(tier);
    setSugarPending({ tier, ...challenge, reward, penalty });
    setSugarPickedPoke(null);
  };

  const handleAcceptSugar = () => {
    if (!sugarPending) return;
    setAppState(prev => ({
      ...prev,
      sugar: {
        ...prev.sugar,
        active: { ...sugarPending, startDate: todayString(), daysCompleted: 0, lastLogDate: null, status: 'running' },
      },
    }));
    setSugarPending(null);
  };

  const handleLogSugar = (date = todayString()) => {
    setAppState(prev => {
      const sa = prev.sugar?.active;
      if (!sa || sa.status !== 'running') return prev;
      if (sa.lastLogDate === date) return prev;
      const newCompleted = sa.daysCompleted + 1;
      const done = newCompleted >= sa.days;
      return {
        ...prev,
        sugar: {
          ...prev.sugar,
          active: { ...sa, daysCompleted: newCompleted, lastLogDate: date, status: done ? 'rewarding' : 'running' },
        },
      };
    });
  };

  const handleClaimSugarReward = (pickedUid) => {
    setAppState(prev => {
      const sa = prev.sugar?.active;
      if (!sa || sa.status !== 'rewarding') return prev;
      const reward = sa.reward;
      let next = { ...prev };
      const applyPack = (s, tier, count) => ({
        ...s,
        packInventory: { ...s.packInventory, [tier]: (s.packInventory[tier] || 0) + count },
      });
      if (reward.type === 'pack') {
        next = applyPack(next, reward.packTier, reward.count);
      } else if (reward.type === 'buddySteps') {
        const targetUid = pickedUid || next.buddy;
        if (targetUid) next = { ...next, buddy: targetUid, pokemon: next.pokemon.map(p => p.uid === targetUid ? { ...p, buddySteps: (p.buddySteps || 0) + reward.amount } : p) };
      } else if (reward.type === 'combo') {
        if (reward.buddySteps) {
          const targetUid = next.buddy;
          if (targetUid) next = { ...next, buddy: targetUid, pokemon: next.pokemon.map(p => p.uid === targetUid ? { ...p, buddySteps: (p.buddySteps || 0) + reward.buddySteps } : p) };
        }
        if (reward.packs) {
          for (const [tier, count] of Object.entries(reward.packs)) next = applyPack(next, tier, count);
        }
      }
      const tier = sa.tier;
      const completedTiers = prev.sugar.completedTiers.includes(tier) ? prev.sugar.completedTiers : [...prev.sugar.completedTiers, tier];
      const tierOrder = ['easy', 'medium', 'hard'];
      const nextTierIdx = tierOrder.indexOf(tier) + 1;
      const unlockedTiers = nextTierIdx < tierOrder.length && !prev.sugar.unlockedTiers.includes(tierOrder[nextTierIdx])
        ? [...prev.sugar.unlockedTiers, tierOrder[nextTierIdx]] : prev.sugar.unlockedTiers;
      return { ...next, challengeLog: [{ date: todayString(), type: 'sugar', tier: sa.tier, outcome: reward.label }, ...(prev.challengeLog || [])], sugar: { ...next.sugar, active: { ...sa, status: 'done' }, completedTiers, unlockedTiers } };
    });
    setSugarPickedPoke(null);
  };

  const handleFreeEvolveSugar = async (uid) => {
    if (freeEvolvingSugar || !uid) return;
    const poke = appState.pokemon.find(p => p.uid === uid);
    if (!poke) return;
    setFreeEvolvingSugar(true);
    try {
      const nextId = await fetchEvolution(poke.dexId);
      if (!nextId) {
        setFreeEvolvingSugar(false);
        setSugarPickedPoke(null);
        setDeltaFlash("⚠ That Pokémon can't evolve further — pick another!");
        setTimeout(() => setDeltaFlash(null), 3000);
        return;
      }
      const [evolved, nextNextIdSugar] = await Promise.all([
        fetchPokemonById(nextId),
        fetchEvolution(nextId).catch(() => null),
      ]);
      const nextEvoDexIdSugar = nextNextIdSugar ?? null;
      setAppState(prev => {
        const sa = prev.sugar?.active;
        const tierOrder = ['easy', 'medium', 'hard'];
        const nextTierIdx = sa ? tierOrder.indexOf(sa.tier) + 1 : -1;
        return {
          ...prev,
          pokemon: prev.pokemon.map(p => p.uid === uid ? { ...p, dexId: evolved.dexId, name: evolved.name, sprite: evolved.sprite, types: evolved.types, timesEvolved: (p.timesEvolved || 0) + 1, buddySteps: 0, nextEvoDexId: nextEvoDexIdSugar, hasPreEvo: true } : p),
          evolutionLog: [{ date: todayString(), from: poke.name, to: evolved.name, method: 'sugar' }, ...(prev.evolutionLog || [])],
          caughtDex: [...new Set([...(prev.caughtDex || []), poke.dexId, evolved.dexId])],
          sugar: {
            ...prev.sugar,
            active: sa ? { ...sa, status: 'done' } : sa,
            completedTiers: sa && !prev.sugar.completedTiers.includes(sa.tier) ? [...prev.sugar.completedTiers, sa.tier] : prev.sugar.completedTiers,
            unlockedTiers: sa && nextTierIdx < tierOrder.length && !prev.sugar.unlockedTiers.includes(tierOrder[nextTierIdx])
              ? [...prev.sugar.unlockedTiers, tierOrder[nextTierIdx]] : prev.sugar.unlockedTiers,
          },
        };
      });
      setDeltaFlash(`✨ ${poke.name} evolved into ${evolved.name}! (Sugar Control reward)`);
      setTimeout(() => setDeltaFlash(null), 4000);
    } catch {}
    setFreeEvolvingSugar(false);
    setSugarPickedPoke(null);
  };

  const handleDismissSugarResult = () => {
    setAppState(prev => ({ ...prev, sugar: { ...prev.sugar, active: null } }));
    setSugarPickedPoke(null);
  };

  // ─── Midnight handlers ────────────────────────────────────────────────
  const handleLogTiming = (date = todayString()) => {
    setAppState(prev => {
      const t = prev.timing || initTiming();
      if (t.lastLogDate === date) return prev;
      const newStreak = t.streak + 1;
      const claimed = t.claimedMilestones || [];
      const hit = TIMING_MILESTONES.find(m => m.days === newStreak && !claimed.includes(m.days));
      return {
        ...prev,
        timing: {
          ...t,
          streak: newStreak,
          lastLogDate: date,
          claimedMilestones: hit ? [...claimed, hit.days] : claimed,
          pendingReward: hit ? hit.tier : t.pendingReward,
        },
      };
    });
  };

  const handleLogWifeSteps = () => {
    const steps = parseInt(wifeChallengeInput, 10);
    if (isNaN(steps) || steps < 0) return;
    const dateToLog = todayString();
    setAppState(prev => ({
      ...prev,
      wifeChallenge: {
        ...(prev.wifeChallenge || initWifeChallenge()),
        logs: { ...((prev.wifeChallenge?.logs) || {}), [dateToLog]: steps },
      },
    }));
    setWifeChallengeInput('');
  };

  const handleClaimWifeVictory = async (month) => {
    if (claimingVictory) return;
    setClaimingVictory(true);
    try {
      const shuffled = [...STARTERS_POOL].sort(() => Math.random() - 0.5);
      const picked = shuffled.slice(0, 3);
      const pokes = await Promise.all(picked.map(id => fetchPokemonById(id)));
      const newPokes = pokes.map(p => ({ ...p, uid: `wc-${month}-${p.dexId}-${Date.now()}${Math.random()}`, packTier: 'epic', buddySteps: 0, caughtDate: todayString() }));
      const monthLabel2 = new Date(month + '-02').toLocaleString('default', { month: 'long', year: 'numeric' });
      setAppState(prev => {
        // this one is claimable per month, so key the check on the month
        if ((prev.wifeChallenge?.claimedMonths || []).includes(month)) return prev;
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...newPokes],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...newPokes.map(p => p.dexId)])],
          wifeChallenge: {
            ...prev.wifeChallenge,
            claimedMonths: [...(prev.wifeChallenge?.claimedMonths || []), month],
          },
          challengeLog: [{ date: todayString(), type: 'wifeChallenge', tier: 'epic', outcome: `Won ${monthLabel2} · 3 Starter Eggs: ${newPokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setVictoryStarters(newPokes);
    } catch {}
    setClaimingVictory(false);
  };

  // ─── Wedding Challenge handlers ──────────────────────────────────────
  const handleGenerateWeddingImage = async () => {
    if (generatingWeddingImage || weddingImage) return;
    setGeneratingWeddingImage(true);
    try {
      const response = await fetch('https://api.segmind.com/v1/nano-banana', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': import.meta.env.VITE_SEGMIND_API_KEY },
        body: JSON.stringify({
          prompt: 'A confident fit Indian man dancing joyfully at a grand luxurious Indian wedding celebration, wearing elegant sherwani, looking fantastic and dashing, vibrant marigold decorations, bokeh fairy lights, euphoric atmosphere, cinematic photography, 4k',
          negative_prompt: 'blurry, low quality, distorted, overweight, sad, ugly, cartoon',
          width: 512,
          height: 512,
          num_inference_steps: 20,
          guidance_scale: 7.5,
        }),
      });
      if (!response.ok) throw new Error('Failed');
      const blob = await response.blob();
      setWeddingImage(URL.createObjectURL(blob));
    } catch { /* silently fail */ }
    setGeneratingWeddingImage(false);
  };

  const handleClaimWeddingReward = async () => {
    if (claimingWeddingReward) return;
    setClaimingWeddingReward(true);
    try {
      const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
      const pool = POOLS.epic.filter(id => !ownedDexIds.has(id));
      const src = pool.length >= 20 ? pool : POOLS.epic;
      const ids = [...src].sort(() => Math.random() - 0.5).slice(0, 20);
      const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
      setAppState(prev => {
        if (prev.weddingChallenge?.claimedReward) return prev;   // beaten to it
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'epic', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
          weddingChallenge: { ...prev.weddingChallenge, claimedReward: true },
          challengeLog: [{ date: todayString(), type: 'wedding', tier: 'epic', outcome: `Won Prashast's Wedding Challenge — ${pokes.length} epic Pokémon: ${pokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`Wedding challenge won! ${pokes.map(p => p.name).join(', ')} are yours!`);
      setTimeout(() => setDeltaFlash(null), 5000);
    } catch { /* silently fail */ }
    setClaimingWeddingReward(false);
  };

  const handleApplyWeddingPenalty = () => {
    setAppState(prev => {
      const epics = prev.pokemon.filter(p => p.packTier === 'epic' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan);
      const toRemove = epics.sort(() => Math.random() - 0.5).slice(0, 5);
      const removeUids = new Set(toRemove.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.filter(p => !removeUids.has(p.uid)),
        weddingChallenge: { ...prev.weddingChallenge, penaltyApplied: true },
        challengeLog: [{ date: todayString(), type: 'wedding', tier: 'epic', outcome: `Lost Prashast's Wedding Challenge — forfeited ${toRemove.length} epic Pokémon: ${toRemove.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
      };
    });
  };

  // ─── Rakshit & Neha Challenge ─────────────────────────────────────────
  const handleClaimRNReward = async () => {
    if (appState.rnChallenge?.claimedReward) return;
    if (claimingRewardRef.current.has('rnChallenge')) return;
    claimingRewardRef.current.add('rnChallenge');
    try {
    const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
    const RARE_IDS = [4, 7, 25, 39, 54, 60, 63, 66, 79, 92, 116, 129, 131, 133, 147];
    const pool = RARE_IDS.filter(id => !ownedDexIds.has(id));
    const src = pool.length >= 5 ? pool : RARE_IDS;
    const ids = [...src].sort(() => Math.random() - 0.5).slice(0, 5);
    const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
    setAppState(prev => {
      if (prev.rnChallenge?.claimedReward) return prev;   // beaten to it
      let ns = {
        ...prev,
        pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'rare', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
        caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
        rnChallenge: { ...prev.rnChallenge, claimedReward: true },
        challengeLog: [{ date: todayString(), type: 'rnChallenge', tier: 'rare', outcome: `Won Rakshit & Neha challenge — 5 Rares + 30k buddy steps` }, ...(prev.challengeLog || [])],
      };
      if (prev.buddy) {
        ns = { ...ns, pokemon: ns.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + 30000 } : p) };
      }
      return ns;
    });
    setDeltaFlash('🎉 Rakshit & Neha challenge won! 5 Rares + 30k buddy steps!');
    setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete('rnChallenge'); }
  };

  const handleApplyRNPenalty = () => {
    setAppState(prev => {
      const commons = prev.pokemon.filter(p => p.packTier === 'common' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan && p.uid !== prev.buddy);
      const toRemove = [...commons].sort(() => Math.random() - 0.5).slice(0, 5);
      const removeUids = new Set(toRemove.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.filter(p => !removeUids.has(p.uid)),
        rnChallenge: { ...prev.rnChallenge, penaltyApplied: true },
        challengeLog: [{ date: todayString(), type: 'rnChallenge', tier: 'common', outcome: `Lost Rakshit & Neha challenge — ${toRemove.length} common Pokémon released: ${toRemove.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
      };
    });
  };

  // ─── Prudhvi Engagement Challenge ────────────────────────────────────
  const handleClaimPrudhviReward = async () => {
    if (appState.prudhviChallenge?.claimedReward) return;
    if (claimingRewardRef.current.has('prudhviChallenge')) return;
    claimingRewardRef.current.add('prudhviChallenge');
    try {
    const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
    const RARE_IDS = [4, 7, 25, 39, 54, 60, 63, 66, 79, 92, 116, 129, 131, 133, 147];
    const pool = RARE_IDS.filter(id => !ownedDexIds.has(id));
    const src = pool.length >= 5 ? pool : RARE_IDS;
    const ids = [...src].sort(() => Math.random() - 0.5).slice(0, 5);
    const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
    setAppState(prev => {
      if (prev.prudhviChallenge?.claimedReward) return prev;   // beaten to it
      let ns = {
        ...prev,
        pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'rare', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
        caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
        prudhviChallenge: { ...prev.prudhviChallenge, claimedReward: true },
        challengeLog: [{ date: todayString(), type: 'prudhviChallenge', tier: 'rare', outcome: `Won Prudhvi's Engagement challenge — 5 Rares + 30k buddy steps` }, ...(prev.challengeLog || [])],
      };
      if (prev.buddy) {
        ns = { ...ns, pokemon: ns.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + 30000 } : p) };
      }
      return ns;
    });
    setDeltaFlash("🎉 Prudhvi's Engagement challenge won! 5 Rares + 30k buddy steps!");
    setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete('prudhviChallenge'); }
  };

  const handleApplyPrudhviPenalty = () => {
    setAppState(prev => {
      const commons = prev.pokemon.filter(p => p.packTier === 'common' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan && p.uid !== prev.buddy);
      const toRemove = [...commons].sort(() => Math.random() - 0.5).slice(0, 5);
      const removeUids = new Set(toRemove.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.filter(p => !removeUids.has(p.uid)),
        prudhviChallenge: { ...prev.prudhviChallenge, penaltyApplied: true },
        challengeLog: [{ date: todayString(), type: 'prudhviChallenge', tier: 'common', outcome: `Lost Prudhvi's Engagement challenge — ${toRemove.length} common Pokémon released: ${toRemove.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
      };
    });
  };

  const handleClaimPrudhviWeddingReward = async () => {
    if (appState.prudhviWeddingChallenge?.claimedReward) return;
    if (claimingRewardRef.current.has('prudhviWeddingChallenge')) return;
    claimingRewardRef.current.add('prudhviWeddingChallenge');
    try {
      const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
      const pool = POOLS.epic.filter(id => !ownedDexIds.has(id));
      const src = pool.length >= 10 ? pool : POOLS.epic;
      const ids = [...src].sort(() => Math.random() - 0.5).slice(0, 10);
      const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
      setAppState(prev => {
        if (prev.prudhviWeddingChallenge?.claimedReward) return prev;
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'epic', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
          prudhviWeddingChallenge: { ...prev.prudhviWeddingChallenge, claimedReward: true },
          challengeLog: [{ date: todayString(), type: 'prudhviWeddingChallenge', tier: 'epic', outcome: `Won Prudhvi's Wedding challenge — ${pokes.length} epic Pokémon: ${pokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`Prudhvi's Wedding challenge won! ${pokes.map(p => p.name).join(', ')} claimed!`);
      setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete('prudhviWeddingChallenge'); }
  };

  const handleApplyPrudhviWeddingPenalty = () => {
    setAppState(prev => {
      const rares = prev.pokemon.filter(p => p.packTier === 'rare' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan && p.uid !== prev.buddy);
      const toRemove = [...rares].sort(() => Math.random() - 0.5).slice(0, 2);
      const removeUids = new Set(toRemove.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.filter(p => !removeUids.has(p.uid)),
        prudhviWeddingChallenge: { ...prev.prudhviWeddingChallenge, penaltyApplied: true },
        challengeLog: [{ date: todayString(), type: 'prudhviWeddingChallenge', tier: 'rare', outcome: `Lost Prudhvi's Wedding challenge — ${toRemove.length} rare Pokémon released: ${toRemove.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
      };
    });
  };

  const handleClaimSingaporeReward = async () => {
    if (appState.singaporeTrip?.claimedReward) return;
    if (claimingRewardRef.current.has('singaporeTrip')) return;
    claimingRewardRef.current.add('singaporeTrip');
    try {
      const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
      const pool = POOLS.epic.filter(id => !ownedDexIds.has(id));
      const src = pool.length >= 10 ? pool : POOLS.epic;
      const ids = [...src].sort(() => Math.random() - 0.5).slice(0, 10);
      const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
      setAppState(prev => {
        if (prev.singaporeTrip?.claimedReward) return prev;   // beaten to it
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'epic', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
          singaporeTrip: { ...prev.singaporeTrip, claimedReward: true },
          challengeLog: [{ date: todayString(), type: 'singaporeTrip', tier: 'epic', outcome: `Won Singapore Trip challenge — ${pokes.length} epic Pokémon: ${pokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`Singapore Trip challenge won! ${pokes.map(p => p.name).join(', ')} claimed!`);
      setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete('singaporeTrip'); }
  };

  // ─── Rameez Sir 100 Day Fitness ──────────────────────────────────────
  const handleClaimRameezReward = async () => {
    const r = appState.rameez || initRameez();
    if (r.rewardClaimed) return;
    if (todayString() <= rameezEndDate()) return;      // not finished yet
    if (claimingRewardRef.current.has('rameez')) return;
    claimingRewardRef.current.add('rameez');
    try {
      const pokes = await Promise.all(EEVEELUTION_DEX_IDS.map(id => fetchPokemonById(id)));
      setAppState(prev => {
        if (prev.rameez?.rewardClaimed) return prev;
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'epic', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
          rameez: { ...prev.rameez, rewardClaimed: true },
          challengeLog: [{ date: todayString(), type: 'rameez', tier: 'epic', outcome: `Completed Rameez Sir 100 Day Fitness — all ${pokes.length} Eevee evolutions: ${pokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`100 days done! All ${pokes.length} Eevee evolutions claimed!`);
      setTimeout(() => setDeltaFlash(null), 6000);
    } finally { claimingRewardRef.current.delete('rameez'); }
  };

  const handleResumeRameez = () => {
    setAppState(prev => ({
      ...prev,
      rameez: { ...(prev.rameez || initRameez()), discontinued: false },
    }));
    setShowRameezPanel(true);
    setDeltaFlash('Rameez Sir 100 Day Fitness resumed');
    setTimeout(() => setDeltaFlash(null), 3000);
  };

  const handleDiscontinueRameez = () => {
    setAppState(prev => ({
      ...prev,
      rameez: { ...(prev.rameez || initRameez()), discontinued: true },
    }));
    setShowRameezPanel(false);
  };

  const handleSaveRameezDay = (date, draft) => {
    setAppState(prev => {
      const r = prev.rameez || initRameez();
      return {
        ...prev,
        rameez: {
          ...r,
          log: {
            ...r.log,
            [date]: (() => {
              const autoBase = {};
              RAMEEZ_FIELDS.filter(f => f.auto).forEach(f => {
                const v = rameezAutoValue(prev, f.key, date);
                if (v !== '' && v != null) autoBase[f.key] = v;
              });
              // drop blanks so a half-typed or untouched field cannot wipe what is stored
              const clean = {};
              Object.entries(draft || {}).forEach(([k, v]) => {
                if (v !== '' && v !== null && v !== undefined) clean[k] = v;
              });
              return { ...autoBase, ...(r.log?.[date] || {}), ...clean, savedAt: new Date().toISOString() };
            })(),
          },
        },
      };
    });
    setRameezDraft(null);
    setDeltaFlash(`Logged ${date} for Rameez Sir`);
    setTimeout(() => setDeltaFlash(null), 3000);
  };



  // One place that turns the log into rows, so the Excel and the Sheets copy
  // can never disagree about what a day contains.
  const buildRameezRows = () => {
    const r = appState.rameez || initRameez();
    const headers = ['Date', 'Day', ...RAMEEZ_FIELDS.map(f => f.record ? `${f.label} (${f.record})` : f.label)];
    const today = todayString();
    const dateSet = new Set();
    for (let i = 0; i < RAMEEZ_DAYS; i++) {
      const d = addDays(RAMEEZ_START, i);
      if (d > today) break;
      dateSet.add(d);
    }
    Object.keys(r.log || {}).forEach(d => { if (d <= today) dateSet.add(d); });

    const rows = [...dateSet].sort().map(date => {
      const e = r.log?.[date] || {};
      const n = daysBetween(RAMEEZ_START, date) + 1;
      const row = { 'Date': date, 'Day': n >= 1 ? n : '' };
      RAMEEZ_FIELDS.forEach((f, idx) => {
        const live = f.auto ? rameezAutoValue(appState, f.key, date) : '';
        if (live !== '' && live !== null && live !== undefined) { row[headers[idx + 2]] = live; return; }
        const logged = e[f.key];
        row[headers[idx + 2]] = (logged !== undefined && logged !== null && logged !== '') ? logged : RAMEEZ_BLANK;
      });
      return row;
    });
    return { headers, rows };
  };

  const handleSyncRameezToSheets = async () => {
    if (rameezSync.state === 'syncing') return;
    const { headers, rows } = buildRameezRows();
    // the Apps Script writes with setValues, so rows go as arrays not objects
    const payload = JSON.stringify({
      headers,
      rows: rows.map(r => headers.map(h => r[h] ?? '')),
      // local time, so the stamp matches the clock on the machine that synced
      syncedAt: new Date().toLocaleString(),
    });

    setRameezSync({ state: 'syncing', msg: 'Sending…' });
    try {
      const res = await fetch(RAMEEZ_SYNC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: payload,
        redirect: 'follow',
      });
      const out = await res.json();
      if (out?.ok) {
        setRameezSync({ state: 'ok', msg: `Synced ${out.rows} day${out.rows !== 1 ? 's' : ''} · ${new Date().toLocaleTimeString()}` });
      } else {
        setRameezSync({ state: 'error', msg: 'The sheet rejected it — check the Apps Script deployment' });
      }
    } catch {
      // the response is often unreadable cross-origin even though the write lands,
      // so resend blind rather than reporting a failure that did not happen
      try {
        await fetch(RAMEEZ_SYNC_URL, {
          method: 'POST',
          mode: 'no-cors',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: payload,
        });
        setRameezSync({ state: 'ok', msg: `Sent ${rows.length} day${rows.length !== 1 ? 's' : ''} — open the sheet to confirm` });
      } catch {
        setRameezSync({ state: 'error', msg: 'Could not reach the sheet — offline, or the deployment URL is wrong' });
      }
    }
    setTimeout(() => setRameezSync(s => (s.state === 'syncing' ? s : { state: 'idle', msg: '' })), 8000);
  };

  const handleExportRameez = () => {
    const r = appState.rameez || initRameez();
    const { headers: HEADERS, rows } = buildRameezRows();

    const ws = XLSX.utils.json_to_sheet(rows, { header: HEADERS });

    // ── presentation only — nothing here changes a value ──
    const EDGE = { style: 'thin', color: { rgb: 'D9D9D9' } };
    const BORDER = { top: EDGE, bottom: EDGE, left: EDGE, right: EDGE };

    HEADERS.forEach((_, c) => {
      const cell = ws[XLSX.utils.encode_cell({ r: 0, c })];
      if (!cell) return;
      cell.s = {
        font: { bold: true, sz: 10, color: { rgb: 'FFFFFF' } },
        fill: { patternType: 'solid', fgColor: { rgb: '1F3864' } },
        alignment: { vertical: 'center', horizontal: 'center', wrapText: true },
        border: BORDER,
      };
    });

    rows.forEach((_, i) => {
      const r = i + 1;
      const band = i % 2 === 1;
      HEADERS.forEach((h, c) => {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        if (!cell) return;
        const missing = cell.v === RAMEEZ_BLANK;
        cell.s = {
          font: missing
            ? { sz: 9, italic: true, color: { rgb: 'A6A6A6' } }
            : { sz: 10, color: { rgb: '222222' }, bold: c <= 1 },
          fill: { patternType: 'solid', fgColor: { rgb: band ? 'F4F6FA' : 'FFFFFF' } },
          alignment: {
            vertical: 'center',
            horizontal: h === 'Date' || h === 'Day' ? 'center' : (typeof cell.v === 'number' ? 'right' : 'left'),
            wrapText: true,
          },
          border: BORDER,
        };
      });
    });

    ws['!cols'] = HEADERS.map(h => ({ wch: Math.min(34, Math.max(11, h.length + 2)) }));
    ws['!rows'] = [{ hpt: 34 }];   // header only; wrapped data rows size themselves
    ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: HEADERS.length - 1 } }) };

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Daily Tracking');


    // written by hand rather than XLSX.writeFile so the header row can be frozen
    const out = xlsxWithFrozenHeader(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));
    downloadBlob(out, `rameez-100day-${todayString()}.xlsx`,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  };

  // ─── 50 Day No Sweets ────────────────────────────────────────────────
  // Grants n Pokémon of a tier, skipping species already owned where possible.
  const grantPokemonByTier = async (tierCounts, ownedDexIds) => {
    const owned = new Set(ownedDexIds);
    const out = [];
    for (const [tier, n] of Object.entries(tierCounts)) {
      const all = POOLS[tier] || [];
      const fresh = all.filter(id => !owned.has(id));
      const src = fresh.length >= n ? fresh : all;
      const ids = [...src].sort(() => Math.random() - 0.5).slice(0, n);
      const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
      pokes.forEach(p => { owned.add(p.dexId); out.push({ ...p, packTier: tier }); });
    }
    return out;
  };

  const handleLogQuota = async (key, date, amountRaw) => {
    const cfg = QUOTA_CHALLENGES[key];
    const amount = Math.max(0, parseFloat(amountRaw) || 0);
    const c = appState[key] || initQuotaChallenge();
    if (c.failedOn) return;                       // abandoned for a week — it is over
    const nextLog = { ...c.log, [date]: amount };
    const penalty = quotaPenaltyFor(key, nextLog, date);
    const alreadyPenalised = (c.penalisedDates || []).includes(date);

    if (penalty && !alreadyPenalised) {
      const ok = window.confirm(
        `Log ${amount}${cfg.unit ? ' ' + cfg.unit : ''} for ${date}?\n\n` +
        `Allowance is ${cfg.quotaLabel} — ${penalty.label}.\n` +
        `You lose ${penalty.lose} common Pokémon.`
      );
      if (!ok) return;
    }

    const after = quotaStats({ ...c, log: nextLog });
    const blockHit = after.streak > 0
      && after.streak % QUOTA_STREAK_BLOCK === 0
      && after.streak !== c.lastRewardedStreak;

    const streakGrant = quotaStreakGrant(key);
    const paysPacks = cfg.rewardKind === 'packs';
    let granted = [];
    if (blockHit && !paysPacks) {
      granted = await grantPokemonByTier(streakGrant, appState.pokemon.map(p => p.dexId));
    }

    setAppState(prev => {
      const cur = prev[key] || initQuotaChallenge();
      let pokemon = prev.pokemon;
      const logLines = [];

      if (penalty && !(cur.penalisedDates || []).includes(date)) {
        const out = releaseCommons({ pokemon, buddy: prev.buddy }, penalty.lose);
        const toRemove = out.released;
        pokemon = out.pokemon;
        logLines.push({ date: todayString(), type: key, tier: null, outcome: `${cfg.title} — over quota on ${date} — ${penalty.label} — ${toRemove.length} common released: ${toRemove.map(p => p.name).join(', ') || 'none left to release'}` });
      }

      if (granted.length) {
        pokemon = [...pokemon, ...granted.map(p => ({ uid: makeUID(), ...p, buddySteps: 0, caughtDate: todayString(), onTeam: false }))];
        logLines.push({ date: todayString(), type: key, tier: 'common', outcome: `${cfg.title} — ${after.streak}-day clean streak — ${granted.length} common Pokémon: ${granted.map(p => p.name).join(', ')}` });
      }

      let packInventory = prev.packInventory;
      if (blockHit && paysPacks) {
        packInventory = { ...packInventory };
        Object.entries(streakGrant).forEach(([t, n]) => { packInventory[t] = (packInventory[t] || 0) + n; });
        logLines.push({ date: todayString(), type: key, tier: null, outcome: `${cfg.title} — ${after.streak}-day clean streak — ${grantLabel(streakGrant, 'packs')}` });
      }

      return {
        ...prev,
        pokemon,
        packInventory,
        caughtDex: [...new Set([...(prev.caughtDex || []), ...granted.map(p => p.dexId)])],
        [key]: {
          ...cur,
          log: { ...cur.log, [date]: amount },
          lastRewardedStreak: blockHit ? after.streak : (after.streak === 0 ? 0 : cur.lastRewardedStreak),
          penalisedDates: penalty && !(cur.penalisedDates || []).includes(date)
            ? [...(cur.penalisedDates || []), date]
            : (cur.penalisedDates || []),
        },
        challengeLog: [...logLines, ...(prev.challengeLog || [])],
      };
    });

    setQuotaInput(q => ({ ...q, [key]: '' }));
    setDeltaFlash(
      penalty ? `${penalty.lose} common released — ${penalty.label}`
      : blockHit ? `${after.streak}-day clean streak — ${grantLabel(streakGrant, paysPacks ? 'packs' : 'Pokémon')}!`
      : amount === 0 ? 'Clean day logged'
      : `${amount}${cfg.unit ? ' ' + cfg.unit : ''} logged — within quota, but the streak resets`
    );
    setTimeout(() => setDeltaFlash(null), 4000);
  };

  const handleClaimQuotaFinal = async (key) => {
    const cfg = QUOTA_CHALLENGES[key];
    const c = appState[key];
    if (!c || c.finalClaimed || c.failedOn) return;
    if (todayString() <= quotaEndDate(key)) return;
    if (claimingRewardRef.current.has(key)) return;
    const { cleanDays } = quotaStats(c);
    const tier = quotaFinalTiers(key).find(t => cleanDays >= t.days);
    if (!tier) return;
    const paysPacks = cfg.rewardKind === 'packs';
    claimingRewardRef.current.add(key);
    try {
      const granted = paysPacks ? [] : await grantPokemonByTier(tier.grant, appState.pokemon.map(p => p.dexId));
      setAppState(prev => {
        if (prev[key]?.finalClaimed) return prev;
        let packInventory = prev.packInventory;
        if (paysPacks) {
          packInventory = { ...packInventory };
          Object.entries(tier.grant).forEach(([t, n]) => { packInventory[t] = (packInventory[t] || 0) + n; });
        }
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...granted.map(p => ({ uid: makeUID(), ...p, buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          packInventory,
          caughtDex: [...new Set([...(prev.caughtDex || []), ...granted.map(p => p.dexId)])],
          [key]: { ...prev[key], finalClaimed: true },
          challengeLog: [{ date: todayString(), type: key, tier: 'epic', outcome: `${cfg.title} — ${cleanDays} clean days — ${tier.label}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${cfg.title} complete! ${tier.label} claimed!`);
      setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete(key); }
  };

  const handleClaimNovReward = async () => {
    if (appState.novChallenge?.claimedReward) return;
    if (claimingRewardRef.current.has('novChallenge')) return;
    claimingRewardRef.current.add('novChallenge');
    try {
      const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
      const pool = POOLS.epic.filter(id => !ownedDexIds.has(id));
      const src = pool.length >= 10 ? pool : POOLS.epic;
      const ids = [...src].sort(() => Math.random() - 0.5).slice(0, 10);
      const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
      setAppState(prev => {
        if (prev.novChallenge?.claimedReward) return prev;
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'epic', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
          novChallenge: { ...prev.novChallenge, claimedReward: true },
          challengeLog: [{ date: todayString(), type: 'novChallenge', tier: 'epic', outcome: `Won ${NOV_MONTH_LABEL} ${NOV_DAYS_REQUIRED}/${NOV_DAYS_IN_MONTH} challenge — ${pokes.length} epic Pokémon: ${pokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${NOV_MONTH_LABEL} challenge won! ${pokes.map(p => p.name).join(', ')} claimed!`);
      setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete('novChallenge'); }
  };

  const handleApplyNovPenalty = () => {
    setAppState(prev => {
      if (prev.novChallenge?.penaltyApplied) return prev;
      const rares = prev.pokemon.filter(p => p.packTier === 'rare' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan && p.uid !== prev.buddy);
      const toRemove = [...rares].sort(() => Math.random() - 0.5).slice(0, 2);
      const removeUids = new Set(toRemove.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.filter(p => !removeUids.has(p.uid)),
        novChallenge: { ...prev.novChallenge, penaltyApplied: true },
        challengeLog: [{ date: todayString(), type: 'novChallenge', tier: 'rare', outcome: `Lost ${NOV_MONTH_LABEL} challenge — ${toRemove.length} rare Pokémon released: ${toRemove.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
      };
    });
  };

  const handleApplySingaporePenalty = () => {
    setAppState(prev => {
      const rares = prev.pokemon.filter(p => p.packTier === 'rare' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan && p.uid !== prev.buddy);
      const toRemove = [...rares].sort(() => Math.random() - 0.5).slice(0, 2);
      const removeUids = new Set(toRemove.map(p => p.uid));
      return {
        ...prev,
        pokemon: prev.pokemon.filter(p => !removeUids.has(p.uid)),
        singaporeTrip: { ...prev.singaporeTrip, penaltyApplied: true },
        challengeLog: [{ date: todayString(), type: 'singaporeTrip', tier: 'rare', outcome: `Lost Singapore Trip challenge — ${toRemove.length} rare Pokémon released: ${toRemove.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
      };
    });
  };

  // ─── 100-day manual-log challenges (Ganji, ACV) ──────────────────────
  const handleLogDayChallenge = (key) => {
    const { target, start } = DAY_CHALLENGES[key];
    setAppState(prev => {
      const today = todayString();
      const c = prev[key] || initDayChallenge(key);
      if (start && today < start) return prev;    // has not begun
      if (c.failedOn) return prev;                // abandoned for a week — it is over
      if (c.lastLogDate === today) return prev;   // already logged today
      if (c.daysDone >= target) return prev;      // target already reached
      return { ...prev, [key]: { ...c, daysDone: c.daysDone + 1, lastLogDate: today, log: [today, ...(c.log || [])] } };
    });
  };

  // undo an accidental log for today
  const handleUndoDayChallenge = (key) => {
    setAppState(prev => {
      const today = todayString();
      const c = prev[key];
      if (!c || c.lastLogDate !== today) return prev;
      const log = (c.log || []).filter(d => d !== today);
      return { ...prev, [key]: { ...c, daysDone: Math.max(0, c.daysDone - 1), lastLogDate: log[0] || null, log } };
    });
  };

  // ─── January 5×5K ────────────────────────────────────────────────────
  const handleLogRun = () => {
    setAppState(prev => {
      const today = todayString();
      if (today < RUN_START || today > RUN_END) return prev;   // outside the window
      const c = prev.runChallenge || initRunChallenge();
      if (c.claimedReward || c.penaltyApplied) return prev;
      if ((c.log || []).includes(today)) return prev;          // already logged today
      if ((c.log || []).length >= RUN_NEED) return prev;       // quota already filled
      return { ...prev, runChallenge: { ...c, log: [today, ...(c.log || [])] } };
    });
  };

  const handleUndoRun = () => {
    setAppState(prev => {
      const today = todayString();
      const c = prev.runChallenge;
      if (!c || !(c.log || []).includes(today)) return prev;
      if (c.claimedReward || c.penaltyApplied) return prev;
      return { ...prev, runChallenge: { ...c, log: c.log.filter(d => d !== today) } };
    });
  };

  const handleClaimRunReward = () => {
    if (appState.runChallenge?.claimedReward) return;
    setAppState(prev => {
      const c = prev.runChallenge || initRunChallenge();
      if (c.claimedReward || c.penaltyApplied) return prev;
      if ((c.log || []).length < RUN_NEED) return prev;
      return {
        ...prev,
        // the buddy steps only land if there is a buddy to take them
        pokemon: prev.pokemon.map(p =>
          p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + RUN_BUDDY_STEPS } : p),
        freeEvolutionCredits: (prev.freeEvolutionCredits || 0) + RUN_FREE_EVOS,
        runChallenge: { ...c, claimedReward: true },
        challengeLog: [{ date: todayString(), type: 'runChallenge', tier: 'epic',
          outcome: `Ran ${RUN_NEED}×5K outside ${RUN_WINDOW_LABEL} — ${freeEvoLabel(RUN_FREE_EVOS)} + ${RUN_BUDDY_STEPS.toLocaleString()} buddy steps. ${FREE_EVO_WHERE}` },
          ...(prev.challengeLog || [])],
      };
    });
    setDeltaFlash(`${RUN_NEED}×5K done — ${freeEvoLabel(RUN_FREE_EVOS)} + ${RUN_BUDDY_STEPS.toLocaleString()} buddy steps!`);
    setTimeout(() => setDeltaFlash(null), 6000);
  };

  const handleApplyRunPenalty = () => {
    setAppState(prev => {
      const c = prev.runChallenge || initRunChallenge();
      if (c.claimedReward || c.penaltyApplied) return prev;
      const buddy = prev.pokemon.find(p => p.uid === prev.buddy);
      const lost = buddy?.buddySteps || 0;
      return {
        ...prev,
        // everything the buddy has banked, gone — it keeps its place as buddy
        pokemon: prev.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: 0 } : p),
        runChallenge: { ...c, penaltyApplied: true, lostSteps: lost },
        challengeLog: [{ date: todayString(), type: 'runChallenge', tier: null,
          outcome: `Missed ${RUN_NEED}×5K ${RUN_WINDOW_LABEL} — ${buddy ? `${buddy.name} lost all ${lost.toLocaleString()} banked steps` : 'no buddy to lose steps'}` },
          ...(prev.challengeLog || [])],
      };
    });
  };

  const handleApplyDecPenalty = () => {
    setAppState(prev => {
      if (prev.decChallenge?.penaltyApplied) return prev;
      const epics = prev.pokemon.filter(p => p.packTier === 'epic' && !p.isDTCollateral && !p.isDTLoan && !p.isLoan && p.uid !== prev.buddy);
      const toRemove = [...epics].sort(() => Math.random() - 0.5).slice(0, DEC_PENALTY_EPICS);
      const gone = new Set(toRemove.map(p => p.uid));
      const until = addDays(todayString(), DEC_BUDDY_FREEZE_DAYS);
      return {
        ...prev,
        pokemon: prev.pokemon.filter(p => !gone.has(p.uid)),
        buddyFrozenUntil: until,
        decChallenge: { ...prev.decChallenge, penaltyApplied: true },
        challengeLog: [{ date: todayString(), type: 'decChallenge', tier: 'epic', outcome: `Lost ${DEC_MONTH_LABEL} step spread — ${toRemove.length} epic released: ${toRemove.map(p => p.name).join(', ') || 'none left'} · buddy frozen until ${until}` }, ...(prev.challengeLog || [])],
      };
    });
  };
  const handleClaimWeightGoal = async () => {
    if (appState.weightGoal?.claimedReward) return;
    if (claimingRewardRef.current.has('weightGoal')) return;
    claimingRewardRef.current.add('weightGoal');
    try {
      const granted = await grantPokemonByTier(WEIGHT_GOAL_REWARD, appState.pokemon.map(p => p.dexId));
      setAppState(prev => {
        if (prev.weightGoal?.claimedReward) return prev;
        const fresh = granted.map(p => ({ uid: makeUID(), ...p, buddySteps: 0, caughtDate: todayString(), onTeam: false, count: 1 }));
        // the buddy steps only land if there is a buddy to take them
        const pokemon = [...prev.pokemon, ...fresh].map(p =>
          p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + WEIGHT_GOAL_BUDDY_STEPS } : p);
        return {
          ...prev,
          pokemon,
          caughtDex: [...new Set([...(prev.caughtDex || []), ...granted.map(p => p.dexId)])],
          freeEvolutionCredits: (prev.freeEvolutionCredits || 0) + WEIGHT_GOAL_FREE_EVOS,
          weightGoal: { ...prev.weightGoal, claimedReward: true },
          challengeLog: [{ date: todayString(), type: 'weightGoal', tier: 'epic',
            outcome: `Reached ${WEIGHT_GOAL_KG}kg — 20 common + 10 rare + 5 epic + ${WEIGHT_GOAL_BUDDY_STEPS.toLocaleString()} buddy steps + ${freeEvoLabel(WEIGHT_GOAL_FREE_EVOS)}` },
            ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${WEIGHT_GOAL_KG}kg reached — reward claimed!`);
      setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete('weightGoal'); }
  };

  const handleClaimDecReward = async () => {
    if (appState.decChallenge?.claimedReward) return;
    if (claimingRewardRef.current.has('decChallenge')) return;
    claimingRewardRef.current.add('decChallenge');
    try {
      const pokes = await Promise.all(DEC_REWARD_DEX.map(id => fetchPokemonById(id)));
      setAppState(prev => {
        if (prev.decChallenge?.claimedReward) return prev;
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'rare', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
          decChallenge: { ...prev.decChallenge, claimedReward: true },
          challengeLog: [{ date: todayString(), type: 'decChallenge', tier: 'rare', outcome: `Won ${DEC_MONTH_LABEL} step spread — ${pokes.length} rare Pokémon: ${pokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${DEC_MONTH_LABEL} challenge won! ${pokes.map(p => p.name).join(', ')} claimed!`);
      setTimeout(() => setDeltaFlash(null), 6000);
    } finally { claimingRewardRef.current.delete('decChallenge'); }
  };
  const handleClaimDayChallenge = async (key) => {
    const { title, target } = DAY_CHALLENGES[key];
    if (appState[key]?.claimedReward || appState[key]?.failedOn) return;
    if ((appState[key]?.daysDone || 0) < target) return;   // not actually finished
    if (claimingRewardRef.current.has(key)) return;
    claimingRewardRef.current.add(key);
    try {
      const ownedDexIds = new Set(appState.pokemon.map(p => p.dexId));
      const pool = POOLS.epic.filter(id => !ownedDexIds.has(id));
      const src = pool.length >= 10 ? pool : POOLS.epic;
      const ids = [...src].sort(() => Math.random() - 0.5).slice(0, 10);
      const pokes = await Promise.all(ids.map(id => fetchPokemonById(id)));
      setAppState(prev => {
        if (prev[key]?.claimedReward) return prev;   // beaten to it
        return {
          ...prev,
          pokemon: [...prev.pokemon, ...pokes.map(p => ({ uid: makeUID(), ...p, packTier: 'epic', buddySteps: 0, caughtDate: todayString(), onTeam: false }))],
          caughtDex: [...new Set([...(prev.caughtDex || []), ...pokes.map(p => p.dexId)])],
          [key]: { ...prev[key], claimedReward: true },
          challengeLog: [{ date: todayString(), type: key, tier: 'epic', outcome: `Completed ${title} — ${pokes.length} epic Pokémon: ${pokes.map(p => p.name).join(', ')}` }, ...(prev.challengeLog || [])],
        };
      });
      setDeltaFlash(`${title} complete! ${pokes.map(p => p.name).join(', ')} claimed!`);
      setTimeout(() => setDeltaFlash(null), 5000);
    } finally { claimingRewardRef.current.delete(key); }
  };

  const handleUndoFast = () => {
    setAppState(prev => {
      const fa = prev.fasting?.active;
      if (!fa || fa.status !== 'running' || fa.lastLogDate !== todayString()) return prev;
      return {
        ...prev,
        fasting: {
          ...prev.fasting,
          active: { ...fa, fastsCompleted: Math.max(0, fa.fastsCompleted - 1), lastLogDate: null },
        },
      };
    });
  };

  const handleUndoSugar = () => {
    setAppState(prev => {
      const sa = prev.sugar?.active;
      if (!sa || sa.status !== 'running' || sa.lastLogDate !== todayString()) return prev;
      return {
        ...prev,
        sugar: {
          ...prev.sugar,
          active: { ...sa, daysCompleted: Math.max(0, sa.daysCompleted - 1), lastLogDate: null },
        },
      };
    });
  };

  const handleUndoTiming = () => {
    setAppState(prev => {
      const t = prev.timing;
      if (!t || t.lastLogDate !== todayString()) return prev;
      return {
        ...prev,
        timing: { ...t, streak: Math.max(0, t.streak - 1), lastLogDate: null },
      };
    });
  };

  const handleClaimTimingReward = () => {
    setAppState(prev => {
      const tier = prev.timing?.pendingReward;
      if (!tier) return prev;
      const streak = prev.timing?.streak || 0;
      return {
        ...prev,
        packInventory: { ...prev.packInventory, [tier]: prev.packInventory[tier] + 1 },
        timing: { ...prev.timing, pendingReward: null },
        challengeLog: [{ date: todayString(), type: 'timing', tier, outcome: `${tier} pack · ${streak}-day streak` }, ...(prev.challengeLog || [])],
      };
    });
  };

  // ─── Calories handlers ───────────────────────────────────────────────
  // Inputs are running TOTALS for the day, like the step entry — not increments.
  // A blank field leaves that side untouched so you can update one without the other.
  const handleSetCalories = (consumedTotal, burntTotal) => {
    const cRaw = String(consumedTotal ?? '').trim();
    const bRaw = String(burntTotal ?? '').trim();
    if (cRaw === '' && bRaw === '') return;

    setAppState(prev => {
      const today = todayString();
      const cal = prev.calories || { todayDate: null, consumed: 0, burnt: 0, logged: false, history: [] };
      const base = cal.todayDate === today ? cal : { ...cal, consumed: 0, burnt: 0, logged: false };

      const nextConsumed = cRaw === '' ? base.consumed : Math.max(0, Number(cRaw) || 0);
      const nextBurnt    = bRaw === '' ? base.burnt    : Math.max(0, Number(bRaw) || 0);
      if (nextConsumed === base.consumed && nextBurnt === base.burnt) return prev;

      const dC = nextConsumed - base.consumed;
      const dB = nextBurnt - base.burnt;
      const parts = [];
      if (dC) parts.push(`${dC > 0 ? '+' : ''}${dC} kcal in`);
      if (dB) parts.push(`${dB > 0 ? '+' : ''}${dB} kcal burnt`);
      setDeltaFlash(parts.join(' · '));
      setTimeout(() => setDeltaFlash(null), 3000);

      return {
        ...prev,
        calories: { ...base, todayDate: today, consumed: nextConsumed, burnt: nextBurnt },
      };
    });
  };

  const handleLogCaloriesDay = () => {
    setAppState(prev => {
      const today = todayString();
      const cal = prev.calories || { todayDate: null, consumed: 0, burnt: 0, logged: false, history: [] };
      if (cal.logged && cal.todayDate === today) return prev;
      const net = (cal.consumed || 0) - (cal.burnt || 0);
      const over = net - CAL_TARGET;
      let next = { ...prev };
      if (over <= 0) {
        // Under target — buddy +2000
        if (prev.buddy) {
          next = { ...next, pokemon: next.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + 2000 } : p) };
        }
      } else {
        // Over target — buddy loses overage steps
        if (prev.buddy) {
          next = { ...next, pokemon: next.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: Math.max(0, (p.buddySteps || 0) - over) } : p) };
        }
      }
      const outcome = over <= 0
        ? `Calories: ${net} kcal net (under target) · buddy +2,000 steps`
        : `Calories: ${net} kcal net (${over} over target) · buddy −${over} steps`;
      return {
        ...next,
        calories: {
          ...cal,
          todayDate: today,
          logged: true,
          history: [{ date: today, consumed: cal.consumed, burnt: cal.burnt, net, over }, ...(cal.history || [])],
        },
        challengeLog: [{ date: today, type: 'calories', tier: over <= 0 ? 'rare' : null, outcome }, ...(prev.challengeLog || [])],
      };
    });
  };

  // ─── Water Intake handlers ────────────────────────────────────────────
  const handleLogWater = (ml) => {
    setAppState(prev => {
      const today = todayString();
      const w = prev.water || initWater();
      const base = w.todayDate === today ? w.todayMl : 0;
      const total = base + ml;
      return { ...prev, water: { ...w, todayMl: total, todayDate: today, history: waterHistoryWith(w.history, today, total) } };
    });
  };

  const handleClaimWaterReward = () => {
    setAppState(prev => {
      const w = prev.water || initWater();
      const milestoneDay = w.pendingReward;
      if (!milestoneDay) return prev;
      const milestone = WATER_MILESTONES.find(m => m.days === milestoneDay);
      if (!milestone) return prev;
      let ns = { ...prev };
      const r = milestone.reward;
      if (r.buddySteps && ns.buddy) {
        ns = { ...ns, pokemon: ns.pokemon.map(p => p.uid === ns.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + r.buddySteps } : p) };
      }
      if (r.packs) {
        const pi = { ...ns.packInventory };
        Object.entries(r.packs).forEach(([t, c]) => { pi[t] = (pi[t] || 0) + c; });
        ns = { ...ns, packInventory: pi };
      }
      if (r.freeEvolutions) ns = { ...ns, freeEvolutionCredits: (ns.freeEvolutionCredits || 0) + r.freeEvolutions };
      if (r.eggs) ns = { ...ns, eggQueue: (ns.eggQueue || 0) + r.eggs };
      const newStreak = Math.max(0, w.streak - milestoneDay);
      ns = { ...ns, water: { ...w, streak: newStreak, pendingReward: null, milestonesCleared: 0 }, challengeLog: [{ date: todayString(), type: 'water', tier: null, outcome: `Claimed ${milestoneDay}-day water streak reward` }, ...(ns.challengeLog || [])] };
      return ns;
    });
  };

  const handleContinueWaterStreak = () => {
    setAppState(prev => {
      const w = prev.water || initWater();
      if (!w.pendingReward) return prev;
      return { ...prev, water: { ...w, pendingReward: null, milestonesCleared: w.pendingReward } };
    });
  };

  const handleClaimDistance = () => {
    const km = parseFloat(distanceInput);
    if (isNaN(km) || km <= 0) return;
    const tier = [...DISTANCE_TIERS].reverse().find(t => km >= t.km) || null;
    setAppState(prev => {
      let next = { ...prev, totalDistanceCovered: Math.round(((prev.totalDistanceCovered || 0) + km) * 10) / 10 };
      if (tier) {
        if (tier.packs.common) next = { ...next, packInventory: { ...next.packInventory, common: next.packInventory.common + tier.packs.common } };
        if (tier.buddySteps > 0 && prev.buddy) next = { ...next, pokemon: next.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + tier.buddySteps } : p) };
      }
      return {
        ...next,
        challengeLog: [{ date: todayString(), type: 'distance', tier: null, outcome: `${km}km covered` }, ...(prev.challengeLog || [])],
      };
    });
    setDistanceInput('');
    setDeltaFlash(tier ? `${km}km logged · ${tier.km}km tier claimed` : `${km}km logged`);
    setTimeout(() => setDeltaFlash(null), 3000);
  };

  const handleClaimMonthlyChallenge = (pct) => {
    let flash = null;
    setAppState(prev => {
      const mc = prev.monthlyChallenge;
      if (!mc) return prev;
      // a rung left over from the month just gone, or one passed this month
      const pending = (mc.pendingClaim?.pcts || []).includes(pct);
      const streak = pending ? (mc.pendingClaim.streak || 0) : (mc.streak || 0);
      const month = pending ? mc.pendingClaim.month : mc.month;
      if (!pending) {
        const pctOver = monthlyPctOver(monthlyActual(prev, mc.month), mc.target);
        const reached = monthlyRungsReached(pctOver, streak).some(r => r.pct === pct);
        if (!reached || (mc.claimedTiers || []).includes(pct)) return prev;
      }

      const idx = MONTHLY_STEP_TIERS.findIndex(t => t.pct === pct);
      if (idx === -1) return prev;
      const pay = monthlyPayFor(idx, streak);

      let next = { ...prev };
      if (pay.buddySteps > 0 && prev.buddy) {
        next = { ...next, pokemon: next.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + pay.buddySteps } : p) };
      }
      for (const [t, count] of Object.entries(pay.packs)) {
        next = { ...next, packInventory: { ...next.packInventory, [t]: (next.packInventory[t] || 0) + count } };
      }
      const packLabel = Object.entries(pay.packs).map(([t, c]) => `${c}× ${t}`).join(' + ') || 'no packs';
      flash = `${MONTHLY_STEP_TIERS[idx].label} claimed — ${pay.buddySteps.toLocaleString()} buddy steps + ${packLabel}`;
      return {
        ...next,
        monthlyChallenge: pending
          ? { ...mc, pendingClaim: (() => {
              const left = mc.pendingClaim.pcts.filter(p2 => p2 !== pct);
              return left.length ? { ...mc.pendingClaim, pcts: left } : null;
            })() }
          : { ...mc, claimedTiers: [...(mc.claimedTiers || []), pct] },
        challengeLog: [{ date: todayString(), type: 'monthly', tier: null,
          outcome: `Monthly Steps — ${month} — ${MONTHLY_STEP_TIERS[idx].label} · ${pay.buddySteps.toLocaleString()} buddy steps + ${packLabel}` },
          ...(prev.challengeLog || [])],
      };
    });
    if (flash) { setDeltaFlash(flash); setTimeout(() => setDeltaFlash(null), 4000); }
  };

  const handleClaimIncline = (tier) => {
    setAppState(prev => {
      let next = { ...prev };
      if (tier.packs.common) next = { ...next, packInventory: { ...next.packInventory, common: next.packInventory.common + tier.packs.common } };
      if (tier.packs.rare)   next = { ...next, packInventory: { ...next.packInventory, rare:   next.packInventory.rare   + tier.packs.rare   } };
      if (tier.buddySteps > 0 && prev.buddy) {
        next = { ...next, pokemon: next.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + tier.buddySteps } : p) };
      }
      return next;
    });
    const parts = [];
    if (tier.packs.rare)    parts.push(`+${tier.packs.rare} rare pack`);
    if (tier.packs.common)  parts.push(`+${tier.packs.common} common pack`);
    if (tier.buddySteps > 0) parts.push(`buddy +${tier.buddySteps.toLocaleString()} steps`);
    setDeltaFlash(`⛰️ ${tier.mins}min incline claimed — ${parts.join(' · ')}`);
    setTimeout(() => setDeltaFlash(null), 3000);
  };

  const handleClaimTreadmill = (tier) => {
    setAppState(prev => {
      let next = { ...prev };
      if (tier.packs.common) next = { ...next, packInventory: { ...next.packInventory, common: next.packInventory.common + tier.packs.common } };
      if (tier.packs.rare)   next = { ...next, packInventory: { ...next.packInventory, rare:   next.packInventory.rare   + tier.packs.rare   } };
      if (tier.buddySteps > 0 && prev.buddy) {
        next = { ...next, pokemon: next.pokemon.map(p => p.uid === prev.buddy ? { ...p, buddySteps: (p.buddySteps || 0) + tier.buddySteps } : p) };
      }
      return next;
    });
    const parts = [];
    if (tier.packs.rare)    parts.push(`+${tier.packs.rare} rare pack`);
    if (tier.packs.common)  parts.push(`+${tier.packs.common} common pack`);
    if (tier.buddySteps > 0) parts.push(`buddy +${tier.buddySteps.toLocaleString()} steps`);
    setDeltaFlash(`🏃 ${tier.mins}min claimed — ${parts.join(' · ')}`);
    setTimeout(() => setDeltaFlash(null), 3000);
  };

  const handleLogWeight = () => {
    const raw = parseFloat(weightInput);
    if (isNaN(raw) || raw <= 0) return;
    const newKg = Math.round(raw * 10) / 10;
    setWeightInput('');
    setAppState(prev => {
      const w = prev.weight || initWeight();
      const today = todayString();

      // Upsert today's entry into history
      const existingIdx = (w.history || []).findIndex(e => e.date === today);
      let newHistory;
      if (existingIdx >= 0) {
        newHistory = w.history.map((e, i) => i === existingIdx ? { date: today, kg: newKg } : e);
      } else {
        newHistory = [...(w.history || []), { date: today, kg: newKg }];
      }

      const newWeight = { lastKg: newKg, lastChangeDate: today, history: newHistory };

      // First ever log
      if ((w.history || []).length === 0 && existingIdx < 0) {
        setWeightResult({ type: 'recorded', kg: newKg });
        setTimeout(() => setWeightResult(null), 4000);
        return { ...prev, weight: newWeight };
      }

      // Compute bands from prior history (exclude today's entry)
      const priorHistory = (w.history || []).filter(e => e.date !== today);
      const bands = calcBollinger(priorHistory);

      if (!bands) {
        const daysLeft = 7 - priorHistory.length;
        setWeightResult({ type: 'recorded', kg: newKg, daysLeft });
        setTimeout(() => setWeightResult(null), 4000);
        return { ...prev, weight: newWeight };
      }

      let next = { ...prev, weight: newWeight };

      if (newKg < bands.lower) {
        // Broke below lower band — exceptional loss, epic pack reward
        next = { ...next, packInventory: { ...next.packInventory, epic: next.packInventory.epic + 1 } };
        setWeightResult({ type: 'band-loss', kg: newKg, lower: bands.lower, upper: bands.upper });
      } else if (newKg > bands.upper) {
        // Broke above upper band — weight spike penalty
        const buddyUid = prev.buddy;
        if (buddyUid) {
          next = {
            ...next,
            pokemon: next.pokemon.map(p =>
              p.uid === buddyUid ? { ...p, buddySteps: Math.floor((p.buddySteps || 0) * 0.5) } : p
            ),
          };
          setWeightResult({ type: 'band-gain', kg: newKg, upper: bands.upper, lower: bands.lower });
        } else {
          setWeightResult({ type: 'band-gain-nobuddy', kg: newKg, upper: bands.upper });
        }
      } else {
        // Within bands — safe daily log
        setWeightResult({ type: 'band-ok', kg: newKg, lower: bands.lower, upper: bands.upper });
      }

      setTimeout(() => setWeightResult(null), 5000);
      return next;
    });
  };

  const handleMidnightSpend = () => { setShowMidnight(false); };
  const handleMidnightDeposit = () => { handleDepositAll(); setShowMidnight(false); };
  const handleMidnightIgnore = () => { setShowMidnight(false); };

  // ─── Pack ref tracking ───────────────────────────────────────────────
  // Store tier of the pack being opened so handleCatch can use it
  const packOpeningRef = useRef(null);
  useEffect(() => { packOpeningRef.current = packOpening; }, [packOpening]);

  // ─── First launch screen ──────────────────────────────────────────────
  if (!appState) {
    return (
      <div className="pw-root">
        <div className="pw-launch-screen">
          <div className="pw-launch-card">
            <div className="pw-launch-icon">👟</div>
            <div className="pw-launch-title">Pokémon Walker</div>
            <div className="pw-launch-subtitle">
              Walk more. Catch more. Spend your daily steps on Pokémon packs.
              Deposit to your Vault for milestone rewards. Build the ultimate collection.
            </div>
            <div className="pw-launch-date">Today: {todayString()}</div>
            <input
              className="pw-launch-input"
              type="number"
              min="0"
              placeholder="Enter today's step count"
              value={launchInput}
              onChange={e => setLaunchInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleLaunch()}
            />
            <button className="pw-launch-btn" onClick={handleLaunch}>
              Start Journey →
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ─── Pack / egg opening overlay ──────────────────────────────────────
  if (milestoneReveal) {
    const { trainer, region, role, fetchedTeam, packTier } = milestoneReveal;
    const tierLabel = packTier === 'rare' ? 'Rare' : 'Epic';
    return (
      <div className="pw-root">
        <div className="ms-reveal-screen">
          <div className="ms-reveal-header">
            <div className="ms-reveal-role">{role === 'champion' ? 'Champion' : role === 'elite4' ? 'Elite Four' : 'Gym Leader'}</div>
            <div className="ms-reveal-trainer">{trainer}</div>
            <div className="ms-reveal-region">{region}</div>
          </div>
          <div className="ms-reveal-team-grid">
            {fetchedTeam.map((p, i) => (
              <div className="ms-reveal-card" key={i} style={{ animationDelay: `${i * 0.08}s` }}>
                <img src={p.sprite} alt={p.name} className="ms-reveal-sprite" />
                <div className="ms-reveal-card-name">{p.name}</div>
              </div>
            ))}
          </div>
          <div className="ms-reveal-reward-row">
            <span className={`ms-reveal-reward-badge ${packTier}`}>
              {fetchedTeam.length} {tierLabel}-tier Pokemon
            </span>
          </div>
          <button className={`ms-reveal-confirm ms-reveal-confirm-${packTier}`} onClick={handleConfirmMilestoneReveal}>
            Add Team to Collection
          </button>
          <button className="ms-reveal-cancel" onClick={() => setMilestoneReveal(null)}>Cancel</button>
        </div>
      </div>
    );
  }

  if (packOpening || eggOpening) {
    return (
      <div className="pw-root">
        <PackOpeningScreen
          tier={packOpening || eggOpening}
          isEgg={!!eggOpening}
          onClose={() => { setPackOpening(null); setEggOpening(null); }}
          onCatch={handleCatch}
          onBoostSpent={handleBoostSpent}
        />
      </div>
    );
  }

  // ─── Helpers for vault milestone bars ────────────────────────────────
  const upcomingMilestones = STARTER_MILESTONES;

  // ─── Total pack count for sticky bar ────────────────────────────────
  const totalPacks = Object.values(appState.packInventory).reduce((a, b) => a + b, 0);

  const allPokes = appState.pokemon;
  const uniqueDex = new Set((appState.caughtDex || allPokes.map(p => p.dexId)).map(Number));

  // ─── Tier lookup for the Pokédex (legendary only counts when vault-claimed) ──
  const pokedexTierByDexId = (() => {
    const rank = { common: 1, rare: 2, epic: 3, legendary: 4 };
    const claimedKeys = new Set(appState.claimedVaultMilestones || []);
    const map = new Map();
    allPokes.forEach(p => {
      const id = Number(p.dexId);
      // legacy 'legendary' packTier is shown as epic — only vault claims are legendary
      const tier = p.packTier === 'legendary' ? 'epic' : p.packTier;
      if (!tier || !rank[tier]) return;
      const current = map.get(id);
      if (!current || rank[tier] > rank[current]) map.set(id, tier);
    });
    LEGENDARY_MILESTONES.forEach(m => {
      if (claimedKeys.has(`legendary:${m.steps}`)) map.set(Number(m.dexId), 'legendary');
    });
    return map;
  })();
  const pokedexRegions = [
    { name: 'Kanto', min: 1, max: 151 },
    { name: 'Johto', min: 152, max: 251 },
    { name: 'Hoenn', min: 252, max: 386 },
    { name: 'Sinnoh', min: 387, max: 493 },
    { name: 'Unova', min: 494, max: 649 },
    { name: 'Kalos', min: 650, max: 721 },
    { name: 'Alola', min: 722, max: 809 },
    { name: 'Galar', min: 810, max: 905 },
    { name: 'Paldea', min: 906, max: 1010 },
  ];

  return (
    <div className="gba-body">
      {showMidnight && (
        <MidnightWarning
          spendable={appState.spendableSteps}
          onSpend={handleMidnightSpend}
          onDeposit={handleMidnightDeposit}
          onIgnore={handleMidnightIgnore}
        />
      )}
      {saveFailed && (
        <div className="bk-alert bk-alert-bad">
          <span>⚠️ Progress is not saving — this browser refused the write. Download a save from the Log tab before closing.</span>
        </div>
      )}
      {loadedFromBackup && !backupNoticeSeen && (
        <div className="bk-alert bk-alert-warn">
          <span>⚠️ The main save was unreadable — restored from the last good backup. Some recent progress may be missing.</span>
          <button className="pw-pack-warning-dismiss" onClick={() => setBackupNoticeSeen(true)}>✕</button>
        </div>
      )}
      {packWarning && (
        <div className="pw-pack-warning-banner">
          <span className="pw-pack-warning-icon">⚠️</span>
          <span className="pw-pack-warning-text">
            {packWarning === '9pm'
              ? `You have ${totalPacks} unopened pack${totalPacks > 1 ? 's' : ''} — they expire at midnight!`
              : `Last chance! ${totalPacks} pack${totalPacks > 1 ? 's' : ''} expire${totalPacks === 1 ? 's' : ''} in under an hour.`}
          </span>
          <button className="pw-pack-warning-dismiss" onClick={() => setPackWarning(null)}>✕</button>
        </div>
      )}
      {stepsWarning && (appState.spendableSteps || 0) > 0 && (
        <div className="pw-pack-warning-banner pw-steps-warning-banner">
          <span className="pw-pack-warning-icon">🏃</span>
          <span className="pw-pack-warning-text">
            You have {fmtFull(appState.spendableSteps)} undeposited steps — deposit them before midnight or they'll be lost!
          </span>
          <button className="pw-pack-warning-dismiss" onClick={() => setStepsWarning(false)}>✕</button>
        </div>
      )}
      {showBuddyPicker && (() => {
        const close = () => { setShowBuddyPicker(false); setBuddyPickTier(null); setBuddyPickUid(null); setBuddyCarryArmed(false); };
        const legDex = new Set(
          LEGENDARY_MILESTONES
            .filter(m => (appState.claimedVaultMilestones || []).includes(`legendary:${m.steps}`))
            .map(m => Number(m.dexId))
        );
        // every Pokémon, not one per species: handleCatch appends a separate
        // entry per catch and each banks its own steps, so two Pikachus are
        // different buddies
        const all = appState.pokemon || [];
        const byTier = k => all.filter(p => buddyTierOf(p, legDex) === k)
          .sort((x, y) => (y.buddySteps || 0) - (x.buddySteps || 0));

        // ── step 2b: one Pokémon, with what it already holds ──
        const chosen = buddyPickUid ? all.find(p => p.uid === buddyPickUid) : null;
        if (chosen) {
          const maxed = isMaxEvolved(chosen);
          const cost = evolveCostFor(chosen);
          // the picker's checker is still walking this one's chain, so we don't
          // yet know whether it starts mid-chain and costs 100k
          const costUnknown = chosen.hasPreEvo === undefined && (chosen.timesEvolved || 0) === 0;
          const banked = chosen.buddySteps || 0;
          const pct = Math.min(100, (banked / cost) * 100);
          const { total: carry } = strandedSteps(all, chosen.uid);
          return (
            <div className="pw-popup-overlay" onClick={close}>
              <div className="bp-modal bp-modal-sm" onClick={e => e.stopPropagation()}>
                <div className="bp-header">
                  <button className="bp-back" onClick={() => setBuddyPickUid(null)}>‹</button>
                  <span className="bp-title">{chosen.name}</span>
                  <button className="bp-close" onClick={close}>✕</button>
                </div>
                <div className="dcs-body">
                  <div className="bp-detail">
                    <img src={chosen.sprite} alt="" className="bp-detail-sprite" />
                    <div className="bp-detail-steps">
                      <span className="bp-detail-n">{fmtFull(banked)}</span>
                      <span className="bp-detail-lbl">steps already banked</span>
                    </div>
                  </div>
                  {maxed ? (
                    <div className="bp-maxed">Fully evolved — steps banked here can't be spent.</div>
                  ) : costUnknown ? (
                    <div className="dcs-line">Checking evolution…</div>
                  ) : (
                    <>
                      <div className="bp-bar"><div className="bp-bar-fill" style={{ width: `${pct}%` }} /></div>
                      <div className="dcs-line">
                        {banked >= cost
                          ? 'Ready to evolve as soon as it is your buddy.'
                          : `${fmtFull(cost - banked)} more to evolve (${fmtFull(cost)} total).`}
                      </div>
                    </>
                  )}
                  {buddyCarryArmed && carry > 0 && (
                    <div className="bp-armed">+{fmtFull(carry)} stranded steps will move across</div>
                  )}
                  <button
                    className="dcs-go bp-make"
                    onClick={() => {
                      handleSetBuddy(chosen.uid);
                      // already confirmed on the way in, so no second prompt
                      if (buddyCarryArmed && carry > 0) handleCarryStrandedSteps(chosen.uid);
                      close();
                    }}
                  >
                    {chosen.uid === appState.buddy ? 'Keep as buddy' : 'Make buddy'}
                  </button>
                </div>
              </div>
            </div>
          );
        }

        // ── step 2a: the Pokémon in one tier ──
        if (buddyPickTier) {
          const meta = BUDDY_TIERS.find(t => t.key === buddyPickTier);
          const list = byTier(buddyPickTier);
          const dupes = {};
          list.forEach(p => { dupes[Number(p.dexId)] = (dupes[Number(p.dexId)] || 0) + 1; });
          return (
            <div className="pw-popup-overlay" onClick={close}>
              <div className="bp-modal" onClick={e => e.stopPropagation()}>
                <div className="bp-header">
                  <button className="bp-back" onClick={() => setBuddyPickTier(null)}>‹</button>
                  <span className="bp-title" style={{ color: meta.color }}>{meta.label}</span>
                  <span className="bp-count">{list.length}</span>
                  <button className="bp-close" onClick={close}>✕</button>
                </div>
                {list.length === 0 ? (
                  <div className="sh-empty">Nothing in this tier yet.</div>
                ) : (
                  <div className="bp-grid">
                    {list.map(p => {
                      const maxed = isMaxEvolved(p);
                      const cost = evolveCostFor(p);
                      const costUnknown = p.hasPreEvo === undefined && (p.timesEvolved || 0) === 0;
                      const banked = p.buddySteps || 0;
                      return (
                        <button
                          key={p.uid}
                          // a maxed Pokémon can bank steps but never spend them, so it
                          // cannot be chosen — its steps are carried off instead
                          disabled={maxed}
                          className={`bp-cell${p.uid === appState.buddy ? ' bp-cell-on' : ''}${maxed ? ' bp-cell-maxed' : ''}`}
                          onClick={() => setBuddyPickUid(p.uid)}
                        >
                          {p.sprite && <img src={p.sprite} alt="" loading="lazy" />}
                          <span className="bp-name">{p.name}</span>
                          {maxed
                            ? <span className="bp-fresh">max evolution</span>
                            : costUnknown
                            ? <span className="bp-fresh">checking…</span>
                            : <span className="bp-steps">{fmtNum(Math.max(0, cost - banked))} to evolve</span>}
                          {dupes[Number(p.dexId)] > 1 && p.timesEvolved > 0 && (
                            <span className="bp-dupe">evolved ×{p.timesEvolved}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
                <div className="bp-foot">Greyed out means fully evolved — it can't take the steps anywhere.</div>
              </div>
            </div>
          );
        }

        // ── step 1: the tiers ──
        const { total: strandedTotal, from: strandedFrom } = strandedSteps(all, null);
        return (
          <div className="pw-popup-overlay" onClick={close}>
            <div className="bp-modal bp-modal-sm" onClick={e => e.stopPropagation()}>
              <div className="bp-header">
                <span className="bp-title">Choose a buddy</span>
                <span className="bp-count">{all.length}</span>
                <button className="bp-close" onClick={close}>✕</button>
              </div>
              <div className="bp-tiers">
                {BUDDY_TIERS.map(t => {
                  const list = byTier(t.key);
                  return (
                    <button
                      key={t.key}
                      className="bp-tier"
                      style={{ background: t.bg, borderColor: t.border }}
                      disabled={list.length === 0}
                      onClick={() => setBuddyPickTier(t.key)}
                    >
                      <span className="bp-tier-n" style={{ color: t.color }}>{list.length}</span>
                      <span className="bp-tier-l" style={{ color: t.color }}>{t.label}</span>
                    </button>
                  );
                })}
              </div>
              {/* shown even at zero, so the mechanic is visible before it applies */}
              <div className={`bp-stranded${strandedTotal > 0 ? '' : ' bp-stranded-none'}`}>
                <div className="bp-stranded-txt">
                  {strandedTotal > 0 ? (
                    <><b>{fmtFull(strandedTotal)}</b> steps stranded on {strandedFrom.length} fully
                    evolved Pokémon — nothing there can ever spend them.</>
                  ) : (
                    <><b>0</b> steps stranded — nothing is sitting on a fully evolved Pokémon.</>
                  )}
                </div>
                <div className="bp-stranded-btns">
                  <button
                    className={`bp-sbtn${buddyCarryArmed ? ' bp-sbtn-on' : ''}`}
                    disabled={strandedTotal === 0}
                    onClick={() => setBuddyCarryArmed(v => !v)}
                  >
                    {buddyCarryArmed ? '✓ moving to your pick' : 'Move to new buddy'}
                  </button>
                  <button
                    className="bp-sbtn bp-sbtn-vault"
                    disabled={strandedTotal === 0}
                    onClick={() => { handleStrandedToVault(); close(); }}
                  >
                    Move to vault
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      {showDaycareStart && (
        <div className="pw-popup-overlay" onClick={() => setShowDaycareStart(false)}>
          <div className="bp-modal bp-modal-sm" onClick={e => e.stopPropagation()}>
            <div className="bp-header">
              <span className="bp-title">🥚 Start a Day Care?</span>
              <button className="bp-close" onClick={() => setShowDaycareStart(false)}>✕</button>
            </div>
            <div className="dcs-body">
              <div className="dcs-line">A random Pokémon is placed in the Day Care — you don't choose which.</div>
              <ul className="dcs-terms">
                <li><b>50,000</b> steps to hatch it into a Rare Pack</li>
                <li><b>10 days</b> before the attempt times out</li>
                <li><b>3 day</b> cooldown once it ends, either way</li>
              </ul>
              <div className="dcs-warn">The clock starts today — there is no pausing it.</div>
              <button
                className="dcs-go"
                disabled={startingDaycare}
                onClick={async () => { await handleStartDaycare(); setShowDaycareStart(false); }}
              >
                {startingDaycare ? 'Starting…' : 'Start Day Care'}
              </button>
            </div>
          </div>
        </div>
      )}
      {topStat && (() => {
        const st = statById(topStat);
        const rows = st?.top ? st.top(statsContext(appState)) : [];
        return (
          <div className="pw-popup-overlay" onClick={() => setTopStat(null)}>
            <div className="tt-modal" onClick={e => e.stopPropagation()}>
              <div className="tt-header">
                <span className="tt-title">{st?.topTitle || st?.label}</span>
                <button className="tt-close" onClick={() => setTopStat(null)}>✕</button>
              </div>
              {rows.length === 0 ? (
                <div className="sh-empty">Nothing logged yet.</div>
              ) : (
                <div className="tt-list">
                  {rows.map((r, i) => (
                    <div className={`tt-row${i === 0 ? ' tt-row-first' : ''}`} key={r.date}>
                      <span className="tt-rank">{i + 1}</span>
                      <span className="tt-val">{r.value}</span>
                      {r.note && (
                        <span className={`tt-note${r.noteClass ? ` ${r.noteClass}` : ''}`} title={r.noteTitle || undefined}>
                          {r.note}
                        </span>
                      )}
                      <span className="tt-date">{r.label || fmtDMY(r.date)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      })()}
      {pcTier && (() => {
        const legDex = new Set(
          LEGENDARY_MILESTONES
            .filter(m => (appState.claimedVaultMilestones || []).includes(`legendary:${m.steps}`))
            .map(m => Number(m.dexId))
        );
        const meta = BUDDY_TIERS.find(t => t.key === pcTier);
        const list = (appState.pokemon || [])
          .filter(p => buddyTierOf(p, legDex) === pcTier)
          .sort((a, b) => Number(a.dexId) - Number(b.dexId));
        return (
          <div className="pw-popup-overlay" onClick={() => setPcTier(null)}>
            <div className="evo-modal" onClick={e => e.stopPropagation()}>
              <div className="evo-header">
                <span className="evo-title" style={{ color: meta.color }}>{meta.label}</span>
                <span className="evo-count">{list.length}</span>
                <button className="evo-close" onClick={() => setPcTier(null)}>✕</button>
              </div>
              {list.length === 0 ? (
                <div className="sh-empty">Nothing in this box.</div>
              ) : (
                <div className="evo-list">
                  {list.map(p => (
                    <button
                      className="pc-row"
                      key={p.uid}
                      style={{ borderLeftColor: meta.color }}
                      onClick={() => { setPcTier(null); setDetailPokemon(p); }}
                    >
                      <span className="pkdex-no">{String(p.dexId).padStart(4, '0')}</span>
                      <span className="pkdex-sprite">{p.sprite && <img src={p.sprite} alt="" loading="lazy" />}</span>
                      <span className="pkdex-name pc-name">
                        {p.name}
                        {p.timesEvolved > 0 && <i className="dexd-tag">evolved</i>}
                        {p.uid === appState.buddy && <i className="dexd-tag dexd-tag-buddy">buddy</i>}
                      </span>
                      <span className="dexd-chev">›</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      })()}
      {boostPickFor && (() => {
        const item = shopItem(boostPickFor);
        if (!item) return null;
        const regions = [
          { name: 'Kanto', min: 1, max: 151 }, { name: 'Johto', min: 152, max: 251 },
          { name: 'Hoenn', min: 252, max: 386 }, { name: 'Sinnoh', min: 387, max: 493 },
          { name: 'Unova', min: 494, max: 649 }, { name: 'Kalos', min: 650, max: 721 },
          { name: 'Alola', min: 722, max: 809 }, { name: 'Galar', min: 810, max: 905 },
          { name: 'Paldea', min: 906, max: 1010 },
        ];
        const reg = regions.find(r => r.name === boostPickRegion) || regions[0];
        const ids = Array.from({ length: reg.max - reg.min + 1 }, (_, i) => reg.min + i);
        const eligibleHere = ids.filter(id => poolTierOf(id) === item.tier).length;
        const owned = new Set((appState.pokemon || []).map(p => Number(p.dexId)));
        const meta = BUDDY_TIERS.find(t => t.key === item.tier);
        return (
          <div className="pw-popup-overlay" onClick={() => setBoostPickFor(null)}>
            <div className="evo-modal" onClick={e => e.stopPropagation()}>
              <div className="evo-header">
                <span className="evo-title">{item.name}</span>
                <span className="evo-count" style={{ color: meta?.color }}>{item.pct}%</span>
                <button className="evo-close" onClick={() => setBoostPickFor(null)}>✕</button>
              </div>
              <div className="sh-filter pcsort">
                <select
                  className="wg-select sh-month"
                  value={boostPickRegion}
                  onChange={e => setBoostPickRegion(e.target.value)}
                >
                  {regions.map(r => <option key={r.name} value={r.name}>{r.name}</option>)}
                </select>
                <span className="sh-filter-sum">{eligibleHere} eligible here</span>
              </div>
              <div className="evo-list">
                <div className="pkdex-list pkdex-list-plain">
                  {ids.map(id => {
                    const pool = poolTierOf(id);
                    const ok = pool === item.tier;
                    const have = owned.has(id);
                    const tmeta = BUDDY_TIERS.find(t => t.key === pool);
                    const Row = ok ? 'button' : 'div';
                    return (
                      <Row
                        key={id}
                        className={`pkdex-row${have ? '' : ' pkdex-row-miss'}${ok ? ' pkdex-row-aimable' : ' pkdex-row-no'}`}
                        onClick={ok ? () => { handleAimBoost(item.id, id); setBoostPickFor(null); } : undefined}
                      >
                        <span className="pkdex-no">{String(id).padStart(4, '0')}</span>
                        <span className="pkdex-sprite">
                          {have && <img src={pokemonSpriteUrl(id)} alt="" loading="lazy" />}
                        </span>
                        <span className="pkdex-name">{dexNames[id] || '———'}</span>
                        {have && <span className="pkdex-ball" title="Caught" />}
                        {ok
                          ? <span className="pkdex-tier" style={{ color: tmeta.color, background: tmeta.bg }}>{tmeta.label}</span>
                          : <span className="pkdex-tier pkdex-tier-no">Ineligible</span>}
                      </Row>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      {boostTarget !== null && (() => {
        const tier = poolTierOf(boostTarget);
        const bag = appState.boostInventory || {};
        const mine = SHOP_ITEMS.filter(i => i.tier === tier && (bag[i.id] || 0) > 0);
        const aimed = (appState.activeBoosts || []).find(a => Number(a.dexId) === boostTarget);
        const name = dexNames[boostTarget] || `#${boostTarget}`;
        const meta = BUDDY_TIERS.find(t => t.key === tier);
        return (
          <div className="pw-popup-overlay" onClick={() => setBoostTarget(null)}>
            <div className="evo-modal dexnew-modal" onClick={e => e.stopPropagation()}>
              <div className="evo-header">
                <span className="evo-title">Aim a boost</span>
                <button className="evo-close" onClick={() => setBoostTarget(null)}>✕</button>
              </div>
              <div className="dexnew-body">
                <img className="pw-popup-sprite dexnew-sprite" src={pokemonSpriteUrl(boostTarget)} alt="" />
                <div className="dexnew-name">{name}</div>
                <div className="dexnew-line" style={{ color: meta?.color }}>{meta?.label} pack</div>
                {mine.length === 0 ? (
                  <div className="sh-empty">
                    No {tier} boosts in the bag — buy one from the Shop in Packs &amp; Vault.
                  </div>
                ) : (
                  <div className="bst-list">
                    {mine.map(i => (
                      <button key={i.id} className="bst-pick" onClick={() => handleAimBoost(i.id, boostTarget)}>
                        <span className="bst-pick-name">{i.name}</span>
                        <span className="bst-pick-pct">{i.pct}%</span>
                        <span className="bst-pick-n">×{bag[i.id]}</span>
                      </button>
                    ))}
                  </div>
                )}
                {aimed && (
                  <div className="dexnew-line dexnew-line-sub">
                    {shopItem(`${aimed.tier}:${aimed.grade}`)?.name} already aimed here — picking replaces it
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}
      {showPcAll && (() => {
        const legDex = new Set(
          LEGENDARY_MILESTONES
            .filter(m => (appState.claimedVaultMilestones || []).includes(`legendary:${m.steps}`))
            .map(m => Number(m.dexId))
        );
        // the array's own order is the order they arrived, which is the tie-break
        // when a day brought several at once
        const q = pcQuery.trim().toLowerCase();
        const rows = (appState.pokemon || [])
          .map((p, i) => ({ p, i }))
          // name or dex number, so "char" and "004" both find Charmander
          .filter(({ p }) => !q
            || String(p.name || '').toLowerCase().includes(q)
            || String(p.dexId).padStart(4, '0').includes(q))
          .sort((a, b) => {
            const da = String(a.p.caughtDate || ''), db = String(b.p.caughtDate || '');
            if (pcSort === 'az') return String(a.p.name).localeCompare(String(b.p.name)) || db.localeCompare(da);
            // an unknown date is not the oldest one — it goes last either way
            if (!da !== !db) return da ? -1 : 1;
            return pcSort === 'old'
              ? (da.localeCompare(db) || a.i - b.i)
              : (db.localeCompare(da) || b.i - a.i);
          });
        const species = new Set(rows.map(r => Number(r.p.dexId))).size;
        return (
          <div className="pw-popup-overlay" onClick={() => { setShowPcAll(false); setPcQuery(''); }}>
            <div className="evo-modal" onClick={e => e.stopPropagation()}>
              <div className="evo-header">
                <span className="evo-title">PC</span>
                <span className="evo-count">{rows.length}</span>
                <button className="evo-close" onClick={() => { setShowPcAll(false); setPcQuery(''); }}>✕</button>
              </div>
              <div className="sh-filter pcsort">
                <input
                  className="rz-input pc-search"
                  type="text"
                  value={pcQuery}
                  placeholder="Search…"
                  onChange={e => setPcQuery(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Escape') setPcQuery(''); }}
                  autoFocus
                />
                {pcQuery && (
                  <button className="pc-search-x" onClick={() => setPcQuery('')} title="Clear">✕</button>
                )}
                <select className="wg-select sh-month" value={pcSort} onChange={e => setPcSort(e.target.value)}>
                  <option value="new">Newest first</option>
                  <option value="old">Oldest first</option>
                  <option value="az">A–Z</option>
                </select>
              </div>
              <div className="sh-filter pcsort pcsort-sum">
                <span className="sh-filter-sum">
                  {q ? `${rows.length} match${rows.length === 1 ? '' : 'es'}` : `${rows.length} stored · ${species} species`}
                </span>
              </div>
              {rows.length === 0 ? (
                <div className="sh-empty">{q ? `Nothing matching “${pcQuery}”.` : 'Nothing stored yet.'}</div>
              ) : (
                <div className="evo-list">
                  {rows.map(({ p }) => {
                    const meta = BUDDY_TIERS.find(t => t.key === buddyTierOf(p, legDex));
                    return (
                      <button
                        className="pc-row"
                        key={p.uid}
                        style={{ borderLeftColor: meta?.color || '#cfc8ba' }}
                        onClick={() => { setShowPcAll(false); setDetailPokemon(p); }}
                      >
                        <span className="pkdex-sprite">{p.sprite && <img src={p.sprite} alt="" loading="lazy" />}</span>
                        <span className="pkdex-name pc-name">
                          {p.name}
                          {meta && (
                            // the left edge already carries the tier as a colour, but
                            // a mixed list needs it named
                            <i className="dexd-tag dexd-tag-tier" style={{ color: meta.color, background: meta.bg }}>
                              {meta.label}
                            </i>
                          )}
                          {p.timesEvolved > 0 && <i className="dexd-tag">evolved</i>}
                          {p.uid === appState.buddy && <i className="dexd-tag dexd-tag-buddy">buddy</i>}
                        </span>
                        <span className="evo-date">{fmtDMY(p.caughtDate)}</span>
                        <span className="dexd-chev">›</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        );
      })()}
      {/* waits its turn behind a reward reveal, which is already on screen */}
      {dexUnlocks.length > 0 && !badgeReveal && (
        <DexUnlockPopup
          items={dexUnlocks}
          names={dexNames}
          onClose={() => setDexUnlocks([])}
        />
      )}
      {showEvoRecords && (
        <EvolutionsPopup
          log={appState.evolutionLog || []}
          onClose={() => setShowEvoRecords(false)}
        />
      )}
      {showStatPicker && (() => {
        const ctx = statsContext(appState);
        const chosen = appState.homeStats || HOME_STATS_DEFAULT;
        const full = chosen.length >= HOME_STATS_MAX;
        const groups = [...new Set(OVERALL_STATS.map(st => st.group))];
        // 90-odd rows is a long scroll, so the groups double as a filter
        const shown = statGroup === 'All' ? groups : groups.filter(g => g === statGroup);
        return (
          <div className="pw-popup-overlay" onClick={() => setShowStatPicker(false)}>
            <div className="osp-modal" onClick={e => e.stopPropagation()}>
              <div className="osp-header">
                <span className="osp-title">All Stats</span>
                <span className="osp-count">{chosen.length} / {HOME_STATS_MAX} pinned</span>
                <button className="osp-close" onClick={() => setShowStatPicker(false)}>✕</button>
              </div>
              <div className="osp-tabs">
                {['All', ...groups].map(g => (
                  <button
                    key={g}
                    className={`osp-tab${statGroup === g ? ' osp-tab-on' : ''}`}
                    onClick={() => setStatGroup(g)}
                  >{g}</button>
                ))}
              </div>
              <div className="osp-body">
                {shown.map(g => (
                  <div key={g}>
                    <div className="osp-group">{g}</div>
                    {OVERALL_STATS.filter(st => st.group === g).map(st => {
                      const out = st.get(ctx);
                      const on = chosen.includes(st.id);
                      // nothing logged for it yet — there is nothing to pin
                      const empty = !out;
                      const locked = !on && full;
                      return (
                        <button
                          key={st.id}
                          className={`osp-row${on ? ' osp-on' : ''}${locked ? ' osp-locked' : ''}`}
                          disabled={empty}
                          onClick={() => { if (on) removeHomeStat(st.id); else if (!full) addHomeStat(st.id); }}
                          title={empty ? 'Nothing logged for this yet'
                            : on ? 'Showing in the boxes up top — tap to remove'
                            : locked ? `All ${HOME_STATS_MAX} boxes are taken` : 'Pin to the boxes up top'}
                        >
                          <span className="osp-tick">{on ? '✓' : locked ? '·' : '+'}</span>
                          <span className="osp-label">{st.label}</span>
                          <span className="osp-val">{out ? out.value : '—'}</span>
                          <span className="osp-sub">{out ? (out.sub || '') : 'nothing logged yet'}</span>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
              <div className="osp-foot">
                {full
                  ? `All ${HOME_STATS_MAX} boxes are taken — tap a ✓ to free one up.`
                  : `Tap + to pin a stat to the boxes up top · room for ${HOME_STATS_MAX - chosen.length} more.`}
              </div>
            </div>
          </div>
        );
      })()}
      {showWeightGraph && (
        <WeightGraphPopup
          history={(appState.weight?.history || []).filter(e => e.date >= WEIGHT_LOG_START)}
          onClose={() => setShowWeightGraph(false)}
        />
      )}
      {rameezViewDate && (() => {
        const r = appState.rameez || initRameez();
        const entry = r.log?.[rameezViewDate] || null;
        // fall back to what the app knows, same as the form does
        const values = {};
        RAMEEZ_FIELDS.forEach(f => {
          const live = f.auto ? rameezAutoValue(appState, f.key, rameezViewDate) : '';
          if (live !== '' && live !== null && live !== undefined) { values[f.key] = live; return; }
          const v = entry?.[f.key];
          values[f.key] = (v !== undefined && v !== null && v !== '') ? v : '';
        });
        const n = daysBetween(RAMEEZ_START, rameezViewDate) + 1;
        return (
          <RameezDayPopup
            date={rameezViewDate}
            dayNo={n >= 1 ? n : null}
            values={values}
            logged={!!entry}
            onClose={() => setRameezViewDate(null)}
            onEdit={() => {
              setRameezEditDate(rameezViewDate === todayString() ? null : rameezViewDate);
              setRameezDraft(null);
              setRameezViewDate(null);
            }}
          />
        );
      })()}
      {showWormGraph && (
        <WormGraph
          month={appState.monthlyChallenge?.month}
          baseMonth={appState.monthlyChallenge?.baseMonth}
          target={appState.monthlyChallenge?.target}
          targetMonth={appState.monthlyChallenge?.month}
          stepHistory={(appState.stepHistory || []).filter(e => e.date >= WORM_START)}
          todayDate={todayString()}
          todaySteps={appState.todaySteps}
          onClose={() => setShowWormGraph(false)}
        />
      )}
      {showPokedex && (
        <PokedexPopup
          caughtDex={uniqueDex}
          tierByDexId={pokedexTierByDexId}
          onClose={() => setShowPokedex(false)}
        />
      )}
      {detailPokemon && (
        <PokemonDetailPopup
          pokemon={detailPokemon}
          allPokemon={appState.pokemon}
          vault={appState.stepVault}
          buddy={appState.buddy}
          onClose={() => setDetailPokemon(null)}
          freeEvos={appState.freeEvolutionCredits || 0}
          onEvolve={handleEvolve}
          onSetBuddy={handleSetBuddy}
          evolving={evolving}
        />
      )}

      <div className="gba-shell">

        {/* Left panel — D-pad */}
        <div className="gba-left-panel">
          <div className="gba-shoulder-l">L</div>
          <div className="gba-led" />
          <div className="gba-dpad">
            <div className="gba-dpad-v" />
            <div className="gba-dpad-h" />
            <div className="gba-dpad-center" />
          </div>
          <div className="gba-select-btn">SELECT</div>
        </div>

        {/* Center — screen */}
        <div className="gba-screen-section">
          <div className="gba-bezel">
            <div className="gba-screen">
              <div className="gba-screen-header">
                <div className="gba-screen-stats">
                  <span className="gba-ss-item">👣 {fmtNum(appState.todaySteps)}</span>
                  <span className="gba-ss-item">🏦 {fmtNum(appState.stepVault)}</span>
                  <span className="gba-ss-item">🎁 {totalPacks}</span>
                </div>
                <HeaderClock dateStr={appState.todayDate} />
              </div>

              <div className="gba-screen-main">
              {/* ── Icon Sidebar ── */}
              <div className="pw-icon-sidebar">
                <button
                  className={`pw-icon-btn pw-icon-home${!showVaultPanel && !showMyPokemonPanel && !showSystemsPanel && !showStepsHistoryPanel ? ' active' : ''}`}
                  onClick={closeAllPanels}
                >
                  <span className="pw-icon-bubble"><span className="pw-icon-emoji">🏠</span></span>
                  <span className="pw-icon-tip">Home</span>
                </button>
                <div className="pw-sidebar-sep" />
                {[
                  { key: 'vault',         icon: '🏦', label: 'Packs & Vault', active: showVaultPanel,         toggle: () => { setShowVaultPanel(p => !p); setShowMyPokemonPanel(false); setShowSystemsPanel(false); setShowStepsHistoryPanel(false); } },
                  { key: 'pokemon',       icon: '🎒', label: 'Pokémon',      active: showMyPokemonPanel,      toggle: () => { setShowMyPokemonPanel(p => !p); setShowVaultPanel(false); setShowSystemsPanel(false); setShowStepsHistoryPanel(false); } },
                  { key: 'systems',       icon: '⚔️', label: 'Objectives',   active: showSystemsPanel,        toggle: () => { setShowSystemsPanel(p => !p); setShowVaultPanel(false); setShowMyPokemonPanel(false); setShowStepsHistoryPanel(false); } },
                  { key: 'history',       icon: '📋', label: 'Log',         active: showStepsHistoryPanel,   toggle: () => { setShowStepsHistoryPanel(p => !p); setShowVaultPanel(false); setShowMyPokemonPanel(false); setShowSystemsPanel(false); } },
                ].map(({ key, icon, label, active, toggle }) => (
                  <button key={key} className={`pw-icon-btn${active ? ' active' : ''}`} onClick={toggle}>
                    <span className="pw-icon-bubble"><span className="pw-icon-emoji">{icon}</span></span>
                    <span className="pw-icon-tip">{label}</span>
                  </button>
                ))}
              </div>
              <div className="gba-screen-content">

                {/* ── Home header ── */}
                <div className="pw-home-header">
                  <span className="pw-ip-title">Home</span>
                </div>

                {/* ── Top Area: Stat Boxes + Buddy Ring ── */}
                {(() => {
                  const statsCtx = statsContext(appState);
                  const buddyPoke = appState.buddy ? appState.pokemon.find(p => p.uid === appState.buddy) : null;
                  const buddySteps = buddyPoke?.buddySteps || 0;
                  const buddyEvolveCost = evolveCostFor(buddyPoke);
                  const buddyPct = Math.min(100, (buddySteps / buddyEvolveCost) * 100);
                  const ringColor = buddyPct >= 100 ? '#16a34a' : buddyPct >= 50 ? '#FFCB05' : '#9ca3af';
                  const ringGradient = buddyPoke
                    ? `conic-gradient(from -90deg, ${ringColor} ${buddyPct.toFixed(1)}%, rgba(0,0,0,0.10) ${buddyPct.toFixed(1)}%)`
                    : 'conic-gradient(rgba(0,0,0,0.08) 0%, rgba(0,0,0,0.08) 100%)';
                  return (
                    <div className="pw-top-area">
                      <div className="pw-stats-boxes">
                        {(appState.homeStats || HOME_STATS_DEFAULT).map(id => {
                          const st = statById(id);
                          const out = st?.get(statsCtx);
                          if (!st) return null;
                          return (
                            <div className="pw-stat-box-sm" key={id}>
                              {st.top && out && (
                                <button
                                  className="pw-stat-info"
                                  title={st.topTitle || 'Breakdown'}
                                  onClick={() => setTopStat(id)}
                                >i</button>
                              )}
                              <span className="pw-stat-box-val">{out ? out.value : '—'}</span>
                              <span className="pw-stat-box-label">{st.label}</span>
                              {out?.sub && <span className="pw-stat-box-sub">{out.sub}</span>}
                            </div>
                          );
                        })}
                      </div>
                      <div className="pw-rings-col">
                      <button className="os-bar" onClick={() => setShowStatPicker(true)}>
                        📊 All Stats
                      </button>
                      <div className="pw-rings-row">
                      <div
                        className={`pw-buddy-ring-wrap${buddyPoke ? ' has-buddy' : ''}`}
                        onClick={() => (buddyPoke ? setShowBuddyDetail(p => !p) : setShowBuddyPicker(true))}
                        title={buddyPoke ? 'Click to see steps' : 'Click to pick a buddy'}
                      >
                        <div className="pw-buddy-ring" style={{ background: ringGradient }}>
                          <div className="pw-buddy-ring-inner">
                            {buddyPoke?.sprite && (
                              <img src={buddyPoke.sprite} alt={buddyPoke.name} className="pw-buddy-ring-sprite" />
                            )}
                          </div>
                        </div>
                        <div className="pw-buddy-ring-label">Buddy</div>
                        {showBuddyDetail && buddyPoke && (
                          <>
                            <div className="pw-buddy-popup-backdrop" onClick={e => { e.stopPropagation(); setShowBuddyDetail(false); setBuddySwapOpen(false); setBuddySwapTier(null); }} />
                          <div className="pw-buddy-popup" onClick={e => e.stopPropagation()}>
                            <div className="pw-buddy-popup-name">{buddyPoke.name}</div>
                            {(() => {
                              // Steps banked past the final evolution buy nothing, so showing a
                              // count climbing toward a target that cannot be reached is a lie.
                              const maxed = buddyNextEvoId !== undefined && isMaxEvolved({ ...buddyPoke, nextEvoDexId: buddyNextEvoId });
                              if (maxed) return (
                                <>
                                  <div className="pw-buddy-maxed">Max evolution reached</div>
                                  <button
                                    className="pw-buddy-swap"
                                    onClick={e => { e.stopPropagation(); setBuddySwapOpen(v => !v); }}
                                  >
                                    Swap buddy<i>{buddySwapOpen ? '▲' : '▼'}</i>
                                  </button>
                                </>
                              );
                              return (
                                <>
                                  <div className="pw-buddy-popup-progress-row">
                                    <span className="pw-buddy-popup-done">{fmtFull(buddySteps)}</span>
                                    <span className="pw-buddy-popup-max">/ {buddyEvolveCost.toLocaleString()}</span>
                                  </div>
                                  <div className="pw-buddy-popup-bar">
                                    <div className="pw-buddy-popup-bar-fill" style={{ width: `${buddyPct.toFixed(1)}%`, background: ringColor }} />
                                  </div>
                                  {buddyNextEvoId === undefined
                                    ? <div className="pw-buddy-popup-left">Checking evolution…</div>
                                    : buddySteps >= buddyEvolveCost
                                    ? <button
                                        className="pw-buddy-popup-evolve"
                                        onClick={e => { e.stopPropagation(); handleBuddyEvolve(); }}
                                        disabled={!!evolving}
                                      >
                                        {evolving === appState.buddy ? 'Evolving…' : '✨ Ready to Evolve!'}
                                      </button>
                                    : <div className="pw-buddy-popup-left">{fmtFull(buddyEvolveCost - buddySteps)} steps left to evolve</div>}
                                  <button
                                    className="pw-buddy-swap"
                                    onClick={e => { e.stopPropagation(); setBuddySwapOpen(v => !v); }}
                                  >
                                    Swap buddy<i>{buddySwapOpen ? '▲' : '▼'}</i>
                                  </button>
                                </>
                              );
                            })()}

                            {buddySwapOpen && (() => {
                              const legDex = new Set(
                                LEGENDARY_MILESTONES
                                  .filter(m => (appState.claimedVaultMilestones || []).includes(`legendary:${m.steps}`))
                                  .map(m => Number(m.dexId))
                              );
                              const all = appState.pokemon || [];
                              const byTier = k => all.filter(p => buddyTierOf(p, legDex) === k)
                                .sort((x, y) => (y.buddySteps || 0) - (x.buddySteps || 0));
                              const { total: strandedTotal, from: strandedFrom } = strandedSteps(all, null);

                              return (
                                <div className="pw-buddy-swaplist">
                                  {/* the stranded steps live here too — routing swap through
                                      this dropdown otherwise made them unreachable */}
                                  <div className={`bswap-stranded${strandedTotal > 0 ? '' : ' bswap-stranded-none'}`}>
                                    <div className="bswap-stranded-txt">
                                      <b>{fmtFull(strandedTotal)}</b> steps stranded
                                      {strandedTotal > 0 ? ` on ${strandedFrom.length} maxed Pokémon` : ''}
                                    </div>
                                    <div className="bswap-stranded-btns">
                                      <button
                                        className={`bswap-sbtn${buddyCarryArmed ? ' bswap-sbtn-on' : ''}`}
                                        disabled={strandedTotal === 0}
                                        onClick={e => { e.stopPropagation(); setBuddyCarryArmed(v => !v); }}
                                      >
                                        {buddyCarryArmed ? '✓ to your pick' : 'To new buddy'}
                                      </button>
                                      <button
                                        className="bswap-sbtn"
                                        disabled={strandedTotal === 0}
                                        onClick={e => { e.stopPropagation(); handleStrandedToVault(); }}
                                      >
                                        To vault
                                      </button>
                                    </div>
                                  </div>

                                  <div className="bswap-tabs">
                                    {BUDDY_TIERS.map(t => {
                                      const n = byTier(t.key).length;
                                      return (
                                        <button
                                          key={t.key}
                                          className={`bswap-tab${buddySwapTier === t.key ? ' bswap-tab-on' : ''}`}
                                          disabled={n === 0}
                                          style={buddySwapTier === t.key ? { background: t.color, borderColor: t.color, color: '#fff' } : { color: t.color, borderColor: t.border }}
                                          onClick={e => { e.stopPropagation(); setBuddySwapTier(v => (v === t.key ? null : t.key)); }}
                                        >
                                          {t.label}<i>{n}</i>
                                        </button>
                                      );
                                    })}
                                  </div>

                                  {buddySwapTier && (() => {
                                    const list = byTier(buddySwapTier);
                                    return (
                                      <div className="bswap-list">
                                        {list.map(p => {
                                          const maxed = isMaxEvolved(p);
                                          const isNow = p.uid === appState.buddy;
                                          return (
                                            <button
                                              key={p.uid}
                                              className={`pw-buddy-swap-row${maxed ? ' bswap-row-maxed' : ''}${isNow ? ' bswap-row-now' : ''}`}
                                              disabled={maxed || isNow}
                                              onClick={e => {
                                                e.stopPropagation();
                                                handleSetBuddy(p.uid);
                                                if (buddyCarryArmed) handleCarryStrandedSteps(p.uid);
                                                setBuddySwapOpen(false);
                                                setBuddySwapTier(null);
                                                setShowBuddyDetail(false);
                                              }}
                                            >
                                              {p.sprite && <img src={p.sprite} alt="" loading="lazy" />}
                                              <span className="pw-buddy-swap-name">{p.name}</span>
                                              <span className="pw-buddy-swap-steps">
                                                {maxed ? 'maxed' : isNow ? 'current' : fmtNum(p.buddySteps || 0)}
                                              </span>
                                            </button>
                                          );
                                        })}
                                      </div>
                                    );
                                  })()}
                                </div>
                              );
                            })()}
                          </div>
                          </>
                        )}
                      </div>

                      {/* Day Care Ring */}
                      {(() => {
                        const dc = appState.daycare || initDaycare();
                        const dcPct = dc.status === 'active' ? Math.min(100, ((dc.stepsAccumulated || 0) / 50000) * 100) : 0;
                        const dcColor = dcPct >= 100 ? '#16a34a' : '#a855f7';
                        const dcGradient = dc.status === 'active'
                          ? `conic-gradient(from -90deg, ${dcColor} ${dcPct.toFixed(1)}%, rgba(168,85,247,0.15) ${dcPct.toFixed(1)}%)`
                          : 'conic-gradient(rgba(168,85,247,0.12) 0%, rgba(168,85,247,0.12) 100%)';
                        // every state is now actionable — available offers a start, the
                        // other two open the detail they always did
                        const isClickable = true;
                        const daysLeft = dc.status === 'active' ? Math.max(0, 10 - daysBetween(dc.startDate, todayString())) : null;
                        const cooldownDays = dc.status === 'cooldown' && dc.cooldownUntil ? Math.max(0, daysBetween(todayString(), dc.cooldownUntil)) : 0;

                        return (
                          <div
                            className={`pw-daycare-ring-wrap${isClickable ? ' pw-daycare-clickable' : ''}${dc.status === 'cooldown' ? ' pw-daycare-cooldown' : ''}`}
                            onClick={() => (dc.status === 'available' ? setShowDaycareStart(true) : setShowDaycareDetail(p => !p))}
                            title={dc.status === 'available' ? 'Click to start a Day Care' : 'Click for details'}
                          >
                            <div className="pw-daycare-ring" style={{ background: dcGradient }}>
                              <div className="pw-daycare-ring-inner">
                                {dc.status === 'active' && dc.pokemon?.sprite
                                  ? <img src={dc.pokemon.sprite} alt={dc.pokemon.name} className="pw-daycare-ring-sprite" />
                                  : <span className="pw-daycare-ring-icon">{dc.status === 'cooldown' ? '😴' : '🥚'}</span>
                                }
                              </div>
                            </div>
                            <div className="pw-daycare-ring-label">Day Care</div>
                            {dc.status === 'available' && <div className="pw-daycare-ready-dot" />}

                            {showDaycareDetail && isClickable && (
                              <>
                                <div className="pw-buddy-popup-backdrop" onClick={e => { e.stopPropagation(); setShowDaycareDetail(false); }} />
                                <div className="pw-daycare-popup" onClick={e => e.stopPropagation()}>
                                  {dc.status === 'active' ? (
                                    <>
                                      <div className="pw-buddy-popup-name">{dc.pokemon?.name}</div>
                                      <div className="pw-buddy-popup-progress-row">
                                        <span className="pw-buddy-popup-done">{fmtFull(dc.stepsAccumulated || 0)}</span>
                                        <span className="pw-buddy-popup-max">/ 50,000</span>
                                      </div>
                                      <div className="pw-buddy-popup-bar">
                                        <div className="pw-buddy-popup-bar-fill" style={{ width: `${dcPct.toFixed(1)}%`, background: dcColor }} />
                                      </div>
                                      <div className="pw-buddy-popup-left">{daysLeft}d left · {fmtFull(50000 - (dc.stepsAccumulated || 0))} steps to go</div>
                                    </>
                                  ) : (
                                    <>
                                      <div className="pw-buddy-popup-name">On Cooldown</div>
                                      <div className="pw-buddy-popup-left">New Pokémon in {cooldownDays} day{cooldownDays !== 1 ? 's' : ''}</div>
                                    </>
                                  )}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })()}
                      </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Today's Steps */}
                <div className="gba-section">
                  <div className="gba-section-title">Today's Steps</div>
                  <div className="gba-step-big">{fmtFull(appState.todaySteps)}</div>
                  <div className="gba-spendable-row">
                    <span className="gba-spendable-label">
                      Available to spend
                      {!editingSpendable && (
                        <button className="gba-spendable-edit-btn" onClick={handleSpendableEdit} title="Correct">✎</button>
                      )}
                    </span>
                    {editingSpendable ? (
                      <div className="gba-spendable-edit-row">
                        <input
                          className="gba-spendable-edit-input"
                          type="number"
                          min="0"
                          value={spendableEditVal}
                          onChange={e => setSpendableEditVal(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') handleSpendableSave(); if (e.key === 'Escape') setEditingSpendable(false); }}
                          autoFocus
                        />
                        <button className="gba-spendable-save-btn" onClick={handleSpendableSave}>✓</button>
                        <button className="gba-spendable-cancel-btn" onClick={() => setEditingSpendable(false)}>✕</button>
                      </div>
                    ) : (
                      <span className="gba-spendable-val">{fmtFull(appState.spendableSteps || 0)}</span>
                    )}
                  </div>
                  <div className="gba-step-row">
                    <input
                      className="gba-step-input"
                      type="number"
                      min="0"
                      placeholder="Today's total steps"
                      value={stepInput}
                      onChange={e => setStepInput(e.target.value)}
                      onKeyDown={e => e.key === 'Enter' && handleSaveSteps()}
                    />
                    <button className="gba-save-btn" onClick={handleSaveSteps}>Save</button>
                  </div>

                  {/* after saving, offer to bank the steps just earned */}
                  {pendingDeposit !== null && (() => {
                    const max = appState.spendableSteps || 0;
                    const n = Math.min(Math.max(0, parseInt(pendingDeposit, 10) || 0), max);
                    return (
                      <div className="dep-row">
                        <span className="dep-label">🏦 Deposit to vault</span>
                        <input
                          className="dep-input"
                          type="number"
                          min="0"
                          max={max}
                          value={pendingDeposit}
                          onChange={e => setPendingDeposit(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') handleDepositAmount(pendingDeposit);
                            if (e.key === 'Escape') setPendingDeposit(null);
                          }}
                          autoFocus
                        />
                        <button className="dep-confirm" disabled={n <= 0} onClick={() => handleDepositAmount(pendingDeposit)}>
                          Deposit
                        </button>
                        <button className="dep-skip" onClick={() => setPendingDeposit(null)}>Skip</button>
                        <span className="dep-hint">keeps {fmtNum(max - n)} spendable</span>
                      </div>
                    );
                  })()}

                  {deltaFlash && <div className="gba-delta-flash">{deltaFlash}</div>}
                </div>

                {/* Daily Rewards — right below step entry */}
                <div className="gba-section">
                  <div className="gba-section-title">Daily Rewards</div>
                  <div className="gba-pack-grid" style={{ gridTemplateColumns: '1fr 1fr 1fr' }}>
                    {(['common', 'rare', 'epic']).map(tier => {
                      const cost = PACK_COSTS[tier];
                      const canAfford = (appState.spendableSteps || 0) >= cost;
                      const pct = Math.min(100, ((appState.spendableSteps || 0) / cost) * 100);
                      return (
                        <div className={`gba-pack-card ${tier}${canAfford ? ' can-afford' : ''}`} key={tier}>
                          <div className="gba-mystery-wrap">
                            <img src={pokemonSpriteUrl(mysteryIds[tier])} alt="???" className="gba-mystery-sprite" />
                            <span className="gba-mystery-q">?</span>
                          </div>
                          <div className="gba-pack-tier">{tier}</div>
                          <div className="gba-pack-pb"><div className="gba-pack-pb-fill" style={{ width: `${pct}%` }} /></div>
                          <div className="gba-pack-cost">{fmtNum(cost)}</div>
                          {canAfford ? (
                            <button className="gba-pack-btn" onClick={() => handleUnlockPack(tier)}>Unlock</button>
                          ) : (
                            <div className="gba-pack-need">−{fmtNum(cost - (appState.spendableSteps || 0))}</div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>



              </div>{/* end gba-screen-content */}

              {/* ── Vault Panel ── */}
              {showVaultPanel && (() => {
                const vaultFrozen = appState.vaultFrozenUntil && Date.now() < appState.vaultFrozenUntil;
                return (
                  <div className="pw-icon-panel">
                    <div className="pw-ip-header">
                      <span className="pw-ip-title">Packs &amp; Vault</span>
                    </div>
                    <div className="pw-ip-body">

                      {/* ── Packs ── */}
                      <div className="pv-sec">
                        <div className="pv-sec-head">
                          <span className="pv-sec-title">📦 Packs</span>
                          {totalPacks > 0
                            ? <span className="pv-sec-badge pv-badge-warn">{totalPacks} unopened</span>
                            : <span className="pv-sec-badge">none yet</span>}
                        </div>
                        <div className="pv-pack-grid">
                          {(['common', 'rare', 'epic']).map(tier => {
                            const n = appState.packInventory[tier] || 0;
                            return (
                              <div className={`pv-pack ${tier}${n > 0 ? ' pv-pack-has' : ''}`} key={tier}>
                                <span className="pv-pack-tier">{tier}</span>
                                <span className="pv-pack-count">{n}</span>
                                {n > 0 ? (
                                  <button className="pv-pack-open" onClick={() => { closeAllPanels(); handleOpenPack(tier); }}>
                                    Open
                                  </button>
                                ) : (
                                  <span className="pv-pack-empty">—</span>
                                )}
                              </div>
                            );
                          })}
                          {/* a free evolution is spent in the Pokémon's own popup, so
                              this reports rather than acts */}
                          <div className={`pv-pack evo${(appState.freeEvolutionCredits || 0) > 0 ? ' pv-pack-has' : ''}`}>
                            <span className="pv-pack-tier">evolution</span>
                            <span className="pv-pack-count">{appState.freeEvolutionCredits || 0}</span>
                            <span className="pv-pack-use">
                              {(appState.freeEvolutionCredits || 0) > 0 ? 'use in PC' : 'no expiry'}
                            </span>
                          </div>
                        </div>
                        <div className="pv-keeps">Free evolutions don't expire — they keep until you spend them.</div>
                        {totalPacks > 0 && (
                          <div className="pv-expiry">⚠ Unopened packs are lost at midnight</div>
                        )}
                      </div>

                      {/* ── Vault ── */}
                      <div className="pv-sec-head" style={{ marginTop: 2 }}>
                        <span className="pv-sec-title">🏦 Vault</span>
                      </div>
                      <div className="pw-panel-hero">
                        <div className="pw-panel-hero-val">{fmtFull(appState.stepVault)}</div>
                        <div className="pw-panel-hero-label">steps banked</div>
                        {appState.spendableSteps > 0 && !vaultFrozen && (
                          <button className="pw-panel-action-btn" onClick={handleDepositAll}>
                            Deposit {fmtFull(appState.spendableSteps)} steps
                          </button>
                        )}
                        {vaultFrozen && (
                          <div className="pw-panel-frozen">
                            Vault frozen — {vaultFreezeLeft(appState.vaultFrozenUntil)}
                          </div>
                        )}
                      </div>
                      {(() => {
                        const vault = appState.stepVault || 0;
                        const claimed = new Set(appState.claimedVaultMilestones || []);
                        const renderTable = (items, getKey, getReward, onClaim) => {
                          const visible = items.filter(ms => !claimed.has(getKey(ms)));
                          if (visible.length === 0) return <div className="sh-empty">All claimed.</div>;
                          return (
                            <table className="ms-table">
                              <thead>
                                <tr className="ms-thead-row">
                                  <th className="ms-th ms-th-name">Name</th>
                                  <th className="ms-th">Region</th>
                                  <th className="ms-th">Reward</th>
                                  <th className="ms-th ms-th-right">Vault needed</th>
                                  <th className="ms-th ms-th-right">Status</th>
                                </tr>
                              </thead>
                              <tbody>
                                {visible.map((ms, i) => {
                                  const canAfford = vault >= ms.threshold;
                                  return (
                                    <tr className={`ms-row${canAfford ? ' ms-ready' : ' ms-locked'}`} key={i}>
                                      <td className="ms-td ms-td-name">
                                        <div className="ms-name">{ms.starter || ms.trainer}</div>
                                        {ms.team && <div className="ms-team">{[...new Set(ms.team)].join(', ')}</div>}
                                        {ms.type && <div className="ms-team">{ms.type}</div>}
                                      </td>
                                      <td className="ms-td ms-td-region">{ms.region}</td>
                                      <td className="ms-td ms-td-reward">
                                        {(() => {
                                          const r = getReward(ms);
                                          return <span className={`vt-tier vt-tier-${r.tier}`}>{r.label}</span>;
                                        })()}
                                      </td>
                                      <td className="ms-td ms-td-steps">{fmtFull(ms.threshold)}</td>
                                      <td className="ms-td ms-td-action">
                                        {canAfford
                                          ? <button className="ms-claim-btn" onClick={() => onClaim(ms)}>Claim</button>
                                          : <span className="ms-need">{fmtFull(ms.threshold - vault)} left</span>
                                        }
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          );
                        };
                        return (
                          <>
                            {/* Two different numbers were sharing one column: the rungs below
                                are balances to reach and cost nothing, the shop's are prices
                                that come out of the vault. Separating them is the only way the
                                ranges stop looking out of order — they genuinely overlap. */}
                            <div className="vt-tabs">
                              <button
                                className={`vt-tab${vaultTab === 'ladder' ? ' vt-tab-on' : ''}`}
                                onClick={() => setVaultTab('ladder')}
                              >
                                <span className="vt-tab-name">Trainers</span>
                                <span className="vt-tab-sub">starters · gyms · elite · champions</span>
                              </button>
                              <button
                                className={`vt-tab${vaultTab === 'exchange' ? ' vt-tab-on' : ''}`}
                                onClick={() => setVaultTab('exchange')}
                              >
                                <span className="vt-tab-name">Direct Pokémon</span>
                                <span className="vt-tab-sub">a named Pokémon, by hand</span>
                              </button>
                              <button
                                className={`vt-tab${vaultTab === 'split' ? ' vt-tab-on' : ''}`}
                                onClick={() => setVaultTab('split')}
                              >
                                <span className="vt-tab-name">Split Evolutions</span>
                                <span className="vt-tab-sub">one Pokémon, more than one path</span>
                              </button>
                              <button
                                className={`vt-tab${vaultTab === 'shop' ? ' vt-tab-on' : ''}`}
                                onClick={() => setVaultTab('shop')}
                              >
                                <span className="vt-tab-name">Shop</span>
                                <span className="vt-tab-sub">boosts — aim a pack at one Pokémon</span>
                              </button>
                            </div>

                            {vaultTab === 'ladder' && (
                              <>
                            <div className="ms-section">
                              <div className="ms-section-header">
                                <span>Starters</span>
                                <span className="ms-header-sub">1x Common Pokemon · one-time each</span>
                              </div>
                              {renderTable(
                                STARTER_MILESTONES,
                                (ms) => `starter:${ms.starter}`,
                                () => ({ tier: 'common', label: '1 Common' }),
                                (ms) => handleClaimVaultMilestone(ms)
                              )}
                            </div>
                            <div className="ms-section">
                              <div className="ms-section-header">
                                <span>Gym Leaders</span>
                                <span className="ms-header-sub">N× Rare packs</span>
                              </div>
                              {renderTable(
                                GYM_LEADER_MILESTONES,
                                (ms) => `gym:${ms.trainer}`,
                                (ms) => ({ tier: 'rare', label: `${ms.team.length} Rare packs` }),
                                (ms) => handleClaimVaultMilestone(ms)
                              )}
                            </div>
                            <div className="ms-section">
                              <div className="ms-section-header">
                                <span>Elite Four</span>
                                <span className="ms-header-sub">N× Epic packs</span>
                              </div>
                              {renderTable(
                                TRAINER_MILESTONES.filter(m => m.role === 'elite4'),
                                (ms) => `elite:${ms.trainer}`,
                                (ms) => ({ tier: 'epic', label: `${ms.team.length} Epic packs` }),
                                (ms) => handleClaimVaultMilestone(ms)
                              )}
                            </div>
                            <div className="ms-section">
                              <div className="ms-section-header">
                                <span>Champions</span>
                                <span className="ms-header-sub">N× Epic packs</span>
                              </div>
                              {renderTable(
                                TRAINER_MILESTONES.filter(m => m.role === 'champion'),
                                (ms) => `elite:${ms.trainer}`,
                                (ms) => ({ tier: 'epic', label: `${ms.team.length} Epic packs` }),
                                (ms) => handleClaimVaultMilestone(ms)
                              )}
                            </div>
                              </>
                            )}

                            {vaultTab === 'shop' && (() => {
                              const bag = appState.boostInventory || {};
                              return (
                                <div className="ms-section">
                                  <table className="ms-table">
                                    <thead>
                                      <tr className="ms-thead-row">
                                        <th className="ms-th ms-th-name">Item</th>
                                        <th className="ms-th ms-th-right">Steps</th>
                                        <th className="ms-th ms-th-right">Owned</th>
                                        <th className="ms-th ms-th-right"></th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {SHOP_ITEMS.map(item => {
                                        const afford = vault >= item.steps;
                                        const owned = bag[item.id] || 0;
                                        return (
                                          <tr className={`ms-row${afford ? ' ms-ready' : ' ms-locked'}`} key={item.id}>
                                            <td className="ms-td ms-td-name">
                                              <div className="ms-name">{item.name}</div>
                                              <div className="ms-team">{item.pct}% chance on a {item.tier} pack</div>
                                            </td>
                                            <td className="ms-td ms-td-steps">{fmtFull(item.steps)}</td>
                                            <td className="ms-td ms-td-steps">{owned || '—'}</td>
                                            <td className="ms-td ms-td-action">
                                              {afford
                                                ? <button className="ms-claim-btn" onClick={() => handleBuyBoost(item)}>Buy</button>
                                                : <span className="ms-need">{fmtFull(item.steps - vault)} short</span>}
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              );
                            })()}

                            {vaultTab === 'split' && (() => {
                              // one row per evolution option, not per Pokémon: 19 that
                              // branch, 46 ways they can go
                              const owned = appState.pokemon || [];
                              const rows = SPLIT_EVOLUTIONS.flatMap(cfg => {
                                const have = owned.filter(p => Number(p.dexId) === cfg.dexId).length;
                                return cfg.into.map(choice => ({ cfg, choice, have }));
                              });
                              return (
                                <div className="ms-section">
                                  <table className="ms-table">
                                    <thead>
                                      <tr className="ms-thead-row">
                                        <th className="ms-th ms-th-name">Pokémon</th>
                                        <th className="ms-th">Region</th>
                                        <th className="ms-th">Evolves into</th>
                                        <th className="ms-th ms-th-right">Criteria</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {rows.map(({ cfg, choice, have }) => {
                                        const inPC = have > 0;
                                        const afford = vault >= cfg.steps;
                                        const eligible = inPC && afford;
                                        const busy = !!evolving && owned.some(p => p.uid === evolving && Number(p.dexId) === cfg.dexId);
                                        return (
                                          <tr
                                            className={`ms-row${eligible ? ' ms-ready' : ' ms-locked'}`}
                                            key={`${cfg.dexId}-${choice.dexId}`}
                                          >
                                            <td className="ms-td ms-td-name">
                                              <div className="ms-name">{cfg.name}</div>
                                              <div className="ms-team">{fmtFull(cfg.steps)} vault steps</div>
                                            </td>
                                            <td className="ms-td ms-td-region">{cfg.region}</td>
                                            <td className="ms-td ms-td-reward">
                                              <div className="ms-name">{choice.name}</div>
                                            </td>
                                            <td className="ms-td ms-td-action">
                                              {!inPC
                                                ? <span className="ms-need">Not in PC</span>
                                                : !afford
                                                  ? <span className="ms-need">{fmtFull(cfg.steps - vault)} short</span>
                                                  : <button
                                                      className="ms-claim-btn"
                                                      disabled={!!evolving}
                                                      onClick={() => handleSplitEvolve(cfg, choice)}
                                                    >{busy ? '…' : 'Evolve'}</button>}
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              );
                            })()}

                            {vaultTab === 'exchange' && (() => {
                              // one price list: the gift/trade/fossil Pokémon run 10K-96K and
                              // the legendaries 100K-300K, so merged they stay ascending
                              const legLeft = LEGENDARY_MILESTONES
                                .filter(m => !claimed.has(`legendary:${m.steps}`))
                                .map(m => ({
                                  key: `legendary:${m.steps}`, steps: m.steps, dexId: m.dexId, name: m.name,
                                  reward: m.classification, tone: m.classification === 'Mythical' ? 'mythical' : 'legendary',
                                  region: getRegion(m.dexId), sub: null, title: null,
                                  claim: () => handleClaimLegendaryMilestone(m),
                                }));
                              const nonLeft = NONWILD_MILESTONES
                                .filter(m => !claimed.has(`nonwild:${m.dexId}`))
                                .map(m => ({
                                  key: `nonwild:${m.dexId}`, steps: m.steps, dexId: m.dexId, name: m.name,
                                  reward: m.tier === 'common' ? 'Common' : 'Rare', tone: m.tier,
                                  // the region where it is handed over, which is not always the
                                  // species' home region — Snom is a Galar Pokémon traded in Paldea
                                  region: m.region, sub: m.method,
                                  title: m.where, claim: () => handleClaimNonwild(m),
                                }));
                              const shown = [...nonLeft, ...legLeft].sort((a, b) => a.steps - b.steps);
                              return (
                                <>
                                  <div className="ms-section">
                                    {shown.length === 0 ? (
                                      <div className="sh-empty">All claimed.</div>
                                    ) : (
                                      <table className="ms-table">
                                        <thead>
                                          <tr className="ms-thead-row">
                                            <th className="ms-th ms-th-name">Name</th>
                                            <th className="ms-th">Region</th>
                                            <th className="ms-th">Reward</th>
                                            <th className="ms-th ms-th-right">Vault spent</th>
                                            <th className="ms-th ms-th-right">Status</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {shown.map(m => {
                                            const unlocked = vault >= m.steps;
                                            return (
                                              <tr className={`ms-row${unlocked ? ' ms-ready' : ' ms-locked'}`} key={m.key}>
                                                <td className="ms-td ms-td-name">
                                                  <div className="ms-name">{m.name}</div>
                                                  {m.sub && <div className="ms-team" title={m.title || undefined}>{m.sub}</div>}
                                                </td>
                                                <td className="ms-td ms-td-region">{m.region}</td>
                                                <td className="ms-td ms-td-reward">
                                                  <span className={`vt-tier vt-tier-${m.tone}`}>{m.reward}</span>
                                                </td>
                                                <td className="ms-td ms-td-steps">{fmtFull(m.steps)}</td>
                                                <td className="ms-td ms-td-action">
                                                  {unlocked
                                                    ? <button className="ms-claim-btn" onClick={m.claim}>Claim</button>
                                                    : <span className="ms-need">{fmtFull(m.steps - vault)} short</span>}
                                                </td>
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    )}
                                  </div>
                                </>
                              );
                            })()}
                          </>
                        );
                      })()}
                    </div>
                  </div>
                );
              })()}

              {/* ── Pack Inventory Panel ── */}
              {/* ── My Pokémon Panel ── */}
              {showMyPokemonPanel && (
                <div className="pw-icon-panel">
                  <div className="pw-ip-header">
                    <span className="pw-ip-title">My Pokémon</span>
                    <span className="mypk-total-badge">{allPokes.length} caught</span>
                  </div>
                  <div className="pw-ip-body">
                    {/* Three boxed sections: the dex itself (read-only), the
                        evolution record, and the PC where a Pokémon is acted on. */}
                    {(() => {
                      const legDex = new Set(
                        LEGENDARY_MILESTONES
                          .filter(m => (appState.claimedVaultMilestones || []).includes(`legendary:${m.steps}`))
                          .map(m => Number(m.dexId))
                      );
                      const tierOf = p => buddyTierOf(p, legDex);
                      const counts = { legendary: 0, epic: 0, rare: 0, common: 0 };
                      allPokes.forEach(p => { counts[tierOf(p)]++; });
                      const region = pokedexRegions.find(r => r.name === dexRegion) || pokedexRegions[0];
                      const caughtHere = [...uniqueDex].filter(id => id >= region.min && id <= region.max).length;

                      return (
                        <>
                          {/* ── Pokédex ── */}
                          <div className="pkbox">
                            <div className="pkbox-head">
                              <span className="pkbox-dot" />
                              <span className="pkbox-title">Pokédex</span>
                              <div className="pkbox-bar"><div className="pkbox-fill" style={{ width: `${(uniqueDex.size / POKEDEX_TOTAL) * 100}%` }} /></div>
                              <span className="pkbox-count">{uniqueDex.size}<i>/{POKEDEX_TOTAL}</i></span>
                            </div>
                            <div className="pkbox-body">
                              <div className="pkreg">
                                {pokedexRegions.map(r => {
                                  const n = [...uniqueDex].filter(id => id >= r.min && id <= r.max).length;
                                  return (
                                    <button
                                      key={r.name}
                                      className={`pkreg-chip${dexRegion === r.name ? ' pkreg-on' : ''}`}
                                      onClick={() => setDexRegion(r.name)}
                                    >
                                      {r.name}<i>{n}</i>
                                    </button>
                                  );
                                })}
                              </div>
                              <button className="pkbox-toggle" onClick={() => setShowDexList(v => !v)}>
                                {region.name} · {caughtHere} of {region.max - region.min + 1}
                                <span className="log-section-chevron">{showDexList ? '▲' : '▼'}</span>
                              </button>
                              {showDexList && (
                                <div className="pkdex-list">
                                  {Array.from({ length: region.max - region.min + 1 }, (_, i) => region.min + i).map(id => {
                                    const have = uniqueDex.has(id);
                                    // the pool decides the tier whether or not it is owned, so
                                    // a blank row still says which boost would reach it
                                    const pool = poolTierOf(id);
                                    const meta = BUDDY_TIERS.find(t => t.key === pool);
                                    const isAimed = (appState.activeBoosts || []).some(a => Number(a.dexId) === id);
                                    // legendaries never come out of a pack, so nothing can aim at one
                                    const canAim = pool !== 'legendary';
                                    const Row = canAim ? 'button' : 'div';
                                    return (
                                      <Row
                                        className={`pkdex-row${have ? '' : ' pkdex-row-miss'}${canAim ? ' pkdex-row-aimable' : ''}${isAimed ? ' pkdex-row-aimed' : ''}`}
                                        key={id}
                                        onClick={canAim ? () => setBoostTarget(id) : undefined}
                                      >
                                        <span className="pkdex-no">{String(id).padStart(4, '0')}</span>
                                        <span className="pkdex-sprite">
                                          {have && <img src={pokemonSpriteUrl(id)} alt="" loading="lazy" />}
                                        </span>
                                        <span className="pkdex-name">
                                          {have ? (dexNames[id] || '…') : (dexNames[id] || '———')}
                                        </span>
                                        {have && <span className="pkdex-ball" title="Caught" />}
                                        {isAimed && <span className="pkdex-aimed-tag">aimed</span>}
                                        {meta && (
                                          <span className="pkdex-tier" style={{ color: meta.color, background: meta.bg }}>
                                            {meta.label}
                                          </span>
                                        )}
                                      </Row>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          </div>

                          {/* ── Evolutions ── */}
                          <button className="pkbox pkbox-btn" onClick={() => setShowEvoRecords(true)}>
                            <span className="pkbox-dot" />
                            <span className="pkbox-title">Evolutions</span>
                            <span className="pkbox-n">{(appState.evolutionLog || []).length}</span>
                            <span className="pkbox-arrow">›</span>
                          </button>

                          {/* ── Items: boosts, and what each is aimed at ── */}
                          {(() => {
                            const bag = appState.boostInventory || {};
                            const inBag = SHOP_ITEMS.filter(i => (bag[i.id] || 0) > 0);
                            const aimed = (appState.activeBoosts || [])
                              .map(a => ({ a, item: shopItem(`${a.tier}:${a.grade}`) }))
                              .filter(x => x.item)
                              .sort((x, y) => y.item.pct - x.item.pct);
                            const total = inBag.reduce((n2, i) => n2 + bag[i.id], 0) + aimed.length;
                            return (
                              <div className="pkbox">
                                <button className="pkbox-head pkbox-head-btn" onClick={() => setShowItems(v => !v)}>
                                  <span className="pkbox-dot" />
                                  <span className="pkbox-title">Items</span>
                                  <span className="pkbox-count">{total}<i> held</i></span>
                                  <span className="log-section-chevron">{showItems ? '▲' : '▼'}</span>
                                </button>
                                {showItems && (
                                  <div className="pkbox-body">
                                    {total === 0 ? (
                                      <div className="sh-empty">Nothing yet — boosts are bought in the Shop, under Packs &amp; Vault.</div>
                                    ) : (
                                      <>
                                        {aimed.map(({ a, item }) => (
                                          <div className="itm-row itm-row-on" key={`aim-${a.dexId}`}>
                                            <img src={pokemonSpriteUrl(a.dexId)} alt="" loading="lazy" />
                                            <span className="itm-name">
                                              {item.name}
                                              <i>aimed at {dexNames[a.dexId] || `#${a.dexId}`} · {item.pct}%</i>
                                            </span>
                                            <button className="itm-unaim" onClick={() => handleUnaimBoost(a.dexId)}>Unaim</button>
                                          </div>
                                        ))}
                                        {inBag.map(i => (
                                          <button
                                            className="itm-row itm-row-btn"
                                            key={i.id}
                                            onClick={() => { setBoostPickFor(i.id); setBoostPickRegion('Kanto'); }}
                                          >
                                            <span className="itm-name">
                                              {i.name}
                                              <i>{i.pct}% on a {i.tier} pack — tap to choose a Pokémon</i>
                                            </span>
                                            <span className="itm-n">×{bag[i.id]}</span>
                                            <span className="dexd-chev">›</span>
                                          </button>
                                        ))}
                                      </>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                          {/* ── PC: where a Pokémon can actually be acted on ── */}
                          <div className="pkbox">
                            <div className="pkbox-head">
                              <span className="pkbox-dot" />
                              <span className="pkbox-title">PC</span>
                              {(appState.freeEvolutionCredits || 0) > 0 && (
                                <span className="pkbox-evo" title={FREE_EVO_WHERE}>
                                  🎟 {appState.freeEvolutionCredits} free evo{appState.freeEvolutionCredits === 1 ? '' : 's'}
                                </span>
                              )}
                              <button
                                className="pkbox-count pkbox-stored"
                                disabled={allPokes.length === 0}
                                onClick={() => setShowPcAll(true)}
                              >
                                {allPokes.length}<i> stored</i>
                                <span className="pkbox-arrow">›</span>
                              </button>
                            </div>
                            <div className="pkbox-body">
                              <div className="pcgrid">
                                {BUDDY_TIERS.map(t => (
                                  <button
                                    key={t.key}
                                    className="pcbox"
                                    style={{ borderColor: t.border, background: t.bg }}
                                    disabled={counts[t.key] === 0}
                                    onClick={() => setPcTier(t.key)}
                                  >
                                    <span className="pcbox-n" style={{ color: t.color }}>{counts[t.key]}</span>
                                    <span className="pcbox-l" style={{ color: t.color }}>{t.label}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        </>
                      );
                    })()}


                  </div>
                </div>
              )}

              {/* ── Systems Panel (Loan + Egg + Challenge) ── */}
              {showSystemsPanel && (
                <div className="pw-icon-panel">
                  <div className="pw-ip-header">
                    <span className="pw-ip-title">Objectives</span>
                  </div>
                  <div className="pw-ip-body">

                    <div className="obj-category-label">Ongoing</div>

                    {/* Monthly Steps Challenge */}
                    <div className="gba-section">
                      <button className="timing-toggle-btn" onClick={() => setShowMonthlyPanel(p => !p)}>
                        Monthly Steps Challenge
                        {monthlyClaimable(appState) && <span className="obj-active-badge">Claim!</span>}
                      </button>
                      {showMonthlyPanel && (() => {
                        const mc = appState.monthlyChallenge;
                        if (!mc) return null;
                        const today = todayString();
                        const currentMonth = today.slice(0, 7);
                        const monthLabel = m => new Date(m + '-02').toLocaleString('default', { month: 'long', year: 'numeric' });
                        const currentSteps = (appState.stepHistory || []).filter(e => e.date.startsWith(mc.month)).reduce((s, e) => s + e.steps, 0) + (mc.month === currentMonth ? (appState.todaySteps || 0) : 0);
                        const barPct = mc.target > 0 ? Math.min(1, currentSteps / mc.target) : 0;
                        const overPct = currentSteps >= mc.target ? Math.round(((currentSteps - mc.target) / mc.target) * 100) : null;
                        const streakBonus = (mc.streak || 0) >= 2;
                        const takenPcts = mc.claimedTiers || [];
                        const pendingPcts = mc.pendingClaim?.pcts || [];
                        const activeTierIdx = overPct !== null ? MONTHLY_STEP_TIERS.findIndex(t => overPct >= t.pct) : -1;
                        const effectiveIdx = streakBonus && activeTierIdx > 0 ? activeTierIdx - 1 : activeTierIdx;
                        const packLabel = packs => Object.entries(packs).map(([t, c]) => `${c}× ${t}`).join(' + ') || '—';

                        // Pace against the same point of the base month. Compares like for
                        // like — days 1..N of each — rather than against the whole month,
                        // which would always read as behind until the very end.
                        const paceDay = mc.month === currentMonth
                          ? Number(today.slice(8, 10))
                          : new Date(Number(mc.month.slice(0, 4)), Number(mc.month.slice(5, 7)), 0).getDate();
                        const baseToDate = (appState.stepHistory || [])
                          .filter(e => e.date.startsWith(mc.baseMonth) && Number(e.date.slice(8, 10)) <= paceDay)
                          .reduce((sum, e) => sum + e.steps, 0);
                        const paceDelta = currentSteps - baseToDate;
                        const pacePct = baseToDate > 0 ? paceDelta / baseToDate : 0;
                        // half the bar each way, saturating at ±50%
                        const paceFill = Math.min(50, Math.abs(pacePct) * 100);

                        // Next threshold to cross. Keyed off the tier actually reached,
                        // not effectiveIdx — the streak bonus shifts the reward, not the
                        // step counts, so using it here would point a tier too far.
                        // Tier thresholds are percentages over the TARGET, because that is the
                        // scale the reward is selected on (pctOver >= t.pct at claim time).
                        // Deriving them from baseSteps advertised thresholds that triggered
                        // earlier than they actually paid out.
                        const tierStepsFor = t => Math.ceil(mc.target * (1 + t.pct / 100));
                        const nextIdx = activeTierIdx === -1 ? MONTHLY_STEP_TIERS.length - 1 : activeTierIdx - 1;
                        const nextTier = nextIdx >= 0 ? MONTHLY_STEP_TIERS[nextIdx] : null;
                        const nextTierSteps = nextTier ? tierStepsFor(nextTier) : null;
                        const toNextTier = nextTierSteps !== null ? nextTierSteps - currentSteps : null;
                        // the steps say which rung you stand on; the streak says which
                        // rung you get paid. They are not the same row.
                        const payTierFor = idx => MONTHLY_STEP_TIERS[streakBonus && idx > 0 ? idx - 1 : idx];
                        return (
                          <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {mc.pendingClaim && (
                              <div style={{ background: '#166534', borderRadius: 6, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                                <div style={{ fontSize: 9, color: '#bbf7d0', fontWeight: 700 }}>{monthLabel(mc.pendingClaim.month)} — {mc.pendingClaim.pctOver}% over target</div>
                                <div style={{ fontSize: 8, color: '#86efac' }}>{mc.pendingClaim.actual.toLocaleString()} steps · target was {mc.pendingClaim.target.toLocaleString()}</div>
                                {streakBonus && <div style={{ fontSize: 8, color: '#fbbf24', fontWeight: 700 }}>{mc.streak}-month streak — reward bumped up one tier!</div>}
                                <button className="fast-claim-btn" style={{ marginTop: 4 }} onClick={handleClaimMonthlyChallenge}>Claim Reward</button>
                              </div>
                            )}

                            <div style={{ fontSize: 9, color: '#9ca3af', textAlign: 'center' }}>
                              {monthLabel(mc.month)} · {mc.streak > 0 && <span style={{ color: '#fbbf24', marginRight: 4 }}>{mc.streak}-month streak ·</span>}Base: {mc.baseSteps.toLocaleString()} steps ({monthLabel(mc.baseMonth)})
                            </div>
                            <div style={{ background: '#1f2937', borderRadius: 4, height: 7, overflow: 'hidden' }}>
                              <div style={{ background: overPct !== null ? '#22c55e' : '#3b82f6', height: '100%', width: `${Math.round(barPct * 100)}%`, transition: 'width 0.3s' }} />
                            </div>
                            <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center' }}>
                              {currentSteps.toLocaleString()} / {mc.target.toLocaleString()} steps
                              {overPct !== null
                                ? <span style={{ color: '#22c55e', marginLeft: 4 }}>+{overPct}% over!</span>
                                : <span style={{ marginLeft: 4 }}>{(mc.target - currentSteps).toLocaleString()} to go</span>}
                            </div>

                            {/* pace vs the same day of the base month */}
                            {baseToDate > 0 && (() => {
                              const ahead = paceDelta >= 0;
                              const tone = ahead ? '#22c55e' : '#f87171';
                              return (
                                <div style={{
                                  display: 'flex', alignItems: 'center', gap: 6,
                                  padding: '4px 8px', borderRadius: 4,
                                  background: ahead ? 'rgba(34,197,94,0.10)' : 'rgba(248,113,113,0.10)',
                                  border: `1px solid ${ahead ? 'rgba(34,197,94,0.30)' : 'rgba(248,113,113,0.30)'}`,
                                }}>
                                  <span style={{ color: tone, fontSize: 10, lineHeight: 1 }}>{ahead ? '▲' : '▼'}</span>
                                  <span style={{ color: tone, fontSize: 10, fontWeight: 800 }}>
                                    {Math.abs(paceDelta).toLocaleString()}
                                  </span>
                                  <span style={{ fontSize: 8, color: '#9ca3af' }}>
                                    {ahead ? 'ahead of' : 'behind'} {monthLabel(mc.baseMonth).split(' ')[0]} pace
                                  </span>
                                  <span style={{ marginLeft: 'auto', fontSize: 8, color: '#6b7280' }}>
                                    {baseToDate.toLocaleString()} by day {paceDay}
                                  </span>
                                </div>
                              );
                            })()}

                            {/* once a tier is cleared, what the next one needs */}
                            {activeTierIdx !== -1 && (
                              <div style={{
                                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                                background: nextTier ? 'rgba(59,130,246,0.12)' : 'rgba(34,197,94,0.12)',
                                border: `1px solid ${nextTier ? 'rgba(59,130,246,0.5)' : 'rgba(34,197,94,0.5)'}`,
                                borderRadius: 5, padding: '5px 8px',
                              }}>
                                {nextTier ? (
                                  <>
                                    <span style={{ fontSize: 8, color: '#9ca3af' }}>Next</span>
                                    <span style={{ fontSize: 10, fontWeight: 800, color: '#60a5fa' }}>{nextTier.label}</span>
                                    <span style={{ fontSize: 8, color: '#6b7280' }}>at {nextTierSteps.toLocaleString()}</span>
                                    <span style={{ fontSize: 9, fontWeight: 800, color: '#93c5fd', marginLeft: 'auto' }}>
                                      {Math.max(0, toNextTier).toLocaleString()} to go
                                    </span>
                                  </>
                                ) : (
                                  <span style={{ fontSize: 9, fontWeight: 800, color: '#22c55e' }}>
                                    Top tier reached — {MONTHLY_STEP_TIERS[0].label}!
                                  </span>
                                )}
                              </div>
                            )}
                            {/* Reward tiers — thresholds shown as actual step counts */}
                            <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 2 }}>
                              {MONTHLY_STEP_TIERS.map((tier, idx) => {
                                const tierSteps = tierStepsFor(tier);
                                const isActive = idx === effectiveIdx && overPct !== null;
                                const payTier = payTierFor(idx);
                                const isReached = overPct !== null && overPct >= tier.pct;
                                const isPending = pendingPcts.includes(tier.pct);
                                const isClaimed = takenPcts.includes(tier.pct);
                                const canClaim = (isReached && !isClaimed) || isPending;
                                const isPast = effectiveIdx !== -1 && idx > effectiveIdx && overPct !== null;
                                const isNext = idx === nextIdx;
                                const stepsLeft = tierSteps - currentSteps;
                                return (
                                  <div key={tier.pct} style={{
                                    display: 'flex', alignItems: 'center', gap: 4, padding: '3px 6px', borderRadius: 4,
                                    background: isActive ? '#14532d' : 'transparent',
                                    border: isActive ? '1px solid #22c55e' : isNext ? '1px dashed #3b82f6' : '1px solid transparent',
                                  }}>
                                    <span style={{ fontSize: 8, color: isActive ? '#22c55e' : isClaimed ? '#4d7c5a' : isPast ? '#6ea97f' : '#9ca3af', fontWeight: isActive ? 700 : 400, minWidth: 90, whiteSpace: 'nowrap' }}>
                                      {tier.label} · {tierSteps.toLocaleString()}
                                    </span>
                                    <span style={{ fontSize: 7, color: isActive ? '#86efac' : isClaimed ? '#3f6b4c' : isPast ? '#5c8f6d' : '#6b7280', flex: 1 }}>
                                      +{(payTier.buddySteps / 1000).toFixed(0)}k buddy · {packLabel(payTier.packs)}
                                    </span>
                                    {isClaimed ? (
                                      <span style={{ fontSize: 9, color: '#4ade80', fontWeight: 900, letterSpacing: 0.3, whiteSpace: 'nowrap' }}>Claimed!</span>
                                    ) : canClaim ? (
                                      <button
                                        onClick={() => handleClaimMonthlyChallenge(tier.pct)}
                                        style={{ fontSize: 9, fontWeight: 900, letterSpacing: 0.3, color: '#04210f', background: '#22c55e', border: 'none', borderRadius: 4, padding: '3px 10px', cursor: 'pointer', boxShadow: '0 0 0 1px #4ade80' }}
                                      >Claim!</button>
                                    ) : null}
                                    {!canClaim && !isClaimed && stepsLeft > 0 && (
                                      <span style={{ fontSize: 7, color: isNext ? '#60a5fa' : '#6b7280', whiteSpace: 'nowrap' }}>
                                        {stepsLeft.toLocaleString()} steps to Claim
                                      </span>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                            <div style={{ fontSize: 7, color: '#6b7280', textAlign: 'center', marginTop: 2 }}>Auto-tracked · next month target = this month actual + 5%{streakBonus ? ' · streak bonus active' : ''}</div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Step Loan */}
                    <div className="gba-section">
                      <button className="loan-eligible-btn" onClick={() => setShowLoanPanel(p => !p)}>
                        🏦 {showLoanPanel ? 'Hide loan info' : 'Eligible for a loan?'}
                        {appState.loan?.status === 'active' && (
                          appState.loan.lastPaidDate === todayString()
                            ? <span className="obj-updated-badge">Updated</span>
                            : <span className="obj-pending-badge">Pending</span>
                        )}
                      </button>
                      {showLoanPanel && (() => {
                        const loan = appState.loan;
                        const totalSteps = appState.totalStepsWalked;
                        const threshold = loanThreshold(loan.index, loan.prevDefaulted);
                        if (loan.status === 'active') {
                          const today = todayString();
                          const paidToday = loan.lastPaidDate === today;
                          const loanPoke = loan.pokemon;
                          return (
                            <div className="loan-panel loan-active">
                              <div className="loan-header">
                                <span className="loan-label">Active Loan · #{loan.index + 1}</span>
                                {loan.graceUsed && !paidToday && <span className="loan-grace-warn">⚠ Grace used — pay today!</span>}
                              </div>
                              <div className="loan-poke-row">
                                {loanPoke?.sprite && <img src={loanPoke.sprite} alt={loanPoke.name} className="loan-poke-sprite" />}
                                <div className="loan-poke-info">
                                  <div className="loan-poke-name">{loanPoke?.name}</div>
                                  <div className="loan-poke-tier">Epic · on loan</div>
                                </div>
                                <div className={`loan-today-badge ${paidToday ? 'paid' : loan.graceUsed ? 'grace' : 'unpaid'}`}>
                                  {paidToday ? '✓ Paid' : loan.graceUsed ? '⚠ Grace' : '● Unpaid'}
                                </div>
                              </div>
                              <div className="loan-progress-row">
                                <span className="loan-progress-label">Day {loan.daysCompleted} / {LOAN_REPAY_DAYS}</span>
                                <div className="loan-bar"><div className="loan-bar-fill" style={{ width: `${(loan.daysCompleted / LOAN_REPAY_DAYS) * 100}%` }} /></div>
                              </div>
                              <div className="loan-daily-reminder">Hit {fmtNum(LOAN_DAILY_REQ)} steps/day · {LOAN_REPAY_DAYS - loan.daysCompleted} days left</div>
                            </div>
                          );
                        }
                        if (loan.status === 'locked' && totalSteps >= threshold) {
                          return (
                            <div className="loan-panel loan-offer">
                              <div className="loan-header">
                                <span className="loan-label">Loan Offer #{loan.index + 1}</span>
                                {loan.prevDefaulted && <span className="loan-penalty-note">+50k threshold (default penalty)</span>}
                              </div>
                              <div className="loan-offer-details">
                                <div className="loan-offer-row"><span>🏆 Reward</span><span>Epic Pokémon</span></div>
                                <div className="loan-offer-row"><span>📅 Duration</span><span>{LOAN_REPAY_DAYS} days</span></div>
                                <div className="loan-offer-row"><span>👟 Daily req.</span><span>{fmtNum(LOAN_DAILY_REQ)} steps</span></div>
                                <div className="loan-offer-row"><span>💰 Total cost</span><span>30,000 steps (3k × 10)</span></div>
                                <div className="loan-offer-row loan-offer-interest"><span>📈 Interest</span><span>50% on 20k base</span></div>
                              </div>
                              <button className="loan-take-btn" onClick={handleTakeLoan} disabled={takingLoan}>
                                {takingLoan ? 'Fetching Pokémon…' : '🤝 Take This Loan'}
                              </button>
                            </div>
                          );
                        }
                        const stepsNeeded = threshold - totalSteps;
                        return (
                          <div className="loan-panel loan-locked">
                            <div className="loan-locked-icon">{stepsNeeded <= LOAN_PREVIEW_WINDOW ? '🔓' : '🔒'}</div>
                            <div className="loan-locked-title">{stepsNeeded <= LOAN_PREVIEW_WINDOW ? 'Almost there —' : ''} Loan #{loan.index + 1}</div>
                            <div className="loan-locked-desc"><strong>{fmtNum(stepsNeeded)}</strong> more lifetime steps to unlock</div>
                            <div className="loan-bar loan-bar-muted"><div className="loan-bar-fill" style={{ width: `${Math.min(totalSteps / threshold, 1) * 100}%` }} /></div>
                            <div className="loan-locked-remaining">Goal: {fmtNum(threshold)} lifetime steps</div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Egg */}
                    <div className="gba-section">
                      <button className="egg-eligible-btn" onClick={() => setShowEggPanel(p => !p)}>
                        🥚 {showEggPanel ? 'Hide egg info' : 'Egg Progress'}
                        {(appState.stepVault || 0) >= EGG_BASE && <span className="obj-updated-badge">Claim!</span>}
                      </button>
                      {showEggPanel && (() => {
                        // the vault must actually hold the steps — spending them
                        // on milestones takes the egg away again
                        const vault = appState.stepVault || 0;
                        const held = Math.min(vault, EGG_BASE);
                        const pct = Math.min(100, (held / EGG_BASE) * 100);
                        const tier = eggTier(appState.egg?.index || 0);

                        if (vault >= EGG_BASE) {
                          return (
                            <div className="egg-panel egg-available">
                              <div className="egg-visual"><span className="egg-icon egg-glow">🥚</span><div className="egg-tier-badge">{tier}</div></div>
                              <div className="egg-avail-title">An egg has appeared!</div>
                              <div className="egg-locked-desc">Costs {fmtNum(EGG_BASE)} vault steps</div>
                              <button className="egg-claim-btn" onClick={handleClaimEgg}>🤲 Claim &amp; Hatch</button>
                            </div>
                          );
                        }
                        return (
                          <div className="egg-panel egg-locked">
                            <div className="egg-visual"><span className="egg-icon egg-dim">🥚</span></div>
                            <div className="egg-locked-desc">{fmtNum(held)} / {fmtNum(EGG_BASE)} vault steps · {tier} next</div>
                            <div className="loan-bar loan-bar-muted"><div className="loan-bar-fill egg-bar-fill" style={{ width: `${pct}%` }} /></div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Bonus Egg Queue (water streak reward) */}
                    {(appState.eggQueue || 0) > 0 && (
                      <div className="gba-section">
                        <div className="egg-panel egg-avail">
                          <div className="egg-visual"><span className="egg-icon egg-glow">🥚</span></div>
                          <div className="egg-avail-title">Bonus Egg × {appState.eggQueue}</div>
                          <button className="egg-claim-btn" onClick={() => {
                            setEggOpening('common');
                            setAppState(prev => ({ ...prev, eggQueue: Math.max(0, (prev.eggQueue || 0) - 1) }));
                          }}>🤲 Hatch Bonus Egg</button>
                        </div>
                      </div>
                    )}

                    {/* Debt Trap Challenge */}
                    <div className="gba-section">
                      <button className="dt-challenge-btn" onClick={() => setShowChallengePanel(p => !p)}>
                        ⚔️ Challenge
                        {appState.debtTrap?.status === 'active' && (
                          appState.debtTrap.lastPaidDate === todayString()
                            ? <span className="obj-updated-badge">Updated</span>
                            : <span className="obj-pending-badge">Pending</span>
                        )}
                        {appState.debtTrap?.status === 'available' && <span className="obj-updated-badge">Available</span>}
                      </button>
                      {showChallengePanel && (() => {
                        const dt = appState.debtTrap;
                        if (!dt) return null;
                        const vaultFrozen = appState.vaultFrozenUntil && Date.now() < appState.vaultFrozenUntil;
                        if (dt.status === 'active') {
                          const today = todayString();
                          const paidToday = dt.lastPaidDate === today;
                          const totalRequired = dt.duration + Math.ceil(dt.daysCompounded);
                          const collateral = appState.pokemon.find(p => p.uid === dt.collateralUid);
                          const companion = dt.legendaryCompanionUid ? appState.pokemon.find(p => p.uid === dt.legendaryCompanionUid) : null;
                          return (
                            <div className="dt-panel dt-active">
                              <div className="dt-header">
                                <span className="dt-faction">{dt.faction}</span>
                                <span className="dt-deal-num">Deal #{dt.index + 1}</span>
                              </div>
                              {vaultFrozen && <div className="dt-vault-frozen">❄️ Vault frozen — {vaultFreezeLeft(appState.vaultFrozenUntil)}</div>}
                              <div className="dt-progress-row">
                                <span className="dt-progress-label">Day {dt.daysCompleted} / {totalRequired}</span>
                                {dt.daysCompounded > 0 && <span className="dt-compounded">+{Math.ceil(dt.daysCompounded)}d added</span>}
                              </div>
                              <div className="loan-bar"><div className="loan-bar-fill dt-bar-fill" style={{ width: `${Math.min((dt.daysCompleted / totalRequired) * 100, 100)}%` }} /></div>
                              <div className="dt-daily-row">
                                <span>👟 {fmtNum(dt.dailyTarget)} steps/day</span>
                                <div className={`dt-today-badge ${paidToday ? 'paid' : 'unpaid'}`}>{paidToday ? '✓ Paid' : '● Due'}</div>
                              </div>
                              {dt.missedDays > 0 && <div className="dt-missed-warn">⚠ {dt.missedDays} missed — {5 - dt.missedDays} left before default</div>}
                              {collateral && (
                                <div className="dt-poke-row">
                                  <span className="dt-poke-label">🔒 At risk</span>
                                  {collateral.sprite && <img src={collateral.sprite} alt={collateral.name} className="dt-poke-sprite" />}
                                  <span className="dt-poke-name">{collateral.name}</span>
                                </div>
                              )}
                              {companion && (
                                <div className="dt-poke-row dt-companion-row">
                                  <span className="dt-poke-label">👑 Companion</span>
                                  {companion.sprite && <img src={companion.sprite} alt={companion.name} className="dt-poke-sprite" />}
                                  <span className="dt-poke-name">{companion.name}</span>
                                </div>
                              )}
                            </div>
                          );
                        }
                        if (dt.status === 'available') {
                          const myPokemon = appState.pokemon.filter(p => !p.isDTCollateral && !p.isDTLoan && !p.isLoan);
                          return (
                            <div className="dt-panel dt-offer">
                              <div className="dt-header">
                                <span className="dt-faction">{dt.faction}</span>
                                <span className="dt-deal-num">Deal #{dt.index + 1}</span>
                              </div>
                              <div className="dt-offer-title">Chandan's Debt Trap Diplomacy Challenge</div>
                              <div className="dt-offer-grid">
                                <div className="dt-offer-row"><span>👟 Daily target</span><span>{fmtNum(dt.dailyTarget)} steps</span></div>
                                <div className="dt-offer-row"><span>📅 Duration</span><span>{dt.duration} days</span></div>
                                <div className="dt-offer-row"><span>📈 Miss penalty</span><span>+{dt.compoundRate}d per miss</span></div>
                                <div className="dt-offer-row dt-risk-row"><span>⚠ Default risk</span><span>lose collateral{dt.index >= 3 ? ' + vault freeze' : ''}</span></div>
                              </div>
                              <div className="dt-reward-section">
                                <div className="dt-reward-title">Immediate Rewards</div>
                                <div className="dt-reward-chips">
                                  {dt.reward.common > 0 && <span className="dt-chip common">{dt.reward.common}× Common</span>}
                                  {dt.reward.rare > 0 && <span className="dt-chip rare">{dt.reward.rare}× Rare</span>}
                                  {dt.reward.epic > 0 && <span className="dt-chip epic">{dt.reward.epic}× Epic</span>}
                                  {dt.reward.vaultBonus > 0 && <span className="dt-chip vault">+{fmtNum(dt.reward.vaultBonus)} vault</span>}
                                  {dt.hasLegendaryCompanion && <span className="dt-chip companion">Epic companion</span>}
                                </div>
                              </div>
                              <div className="dt-collateral-section">
                                <div className="dt-collateral-title">🔒 Pick your collateral (lost on default)</div>
                                {myPokemon.length === 0 ? (
                                  <div className="dt-no-pokemon">Catch Pokémon first to proceed</div>
                                ) : (
                                  <div className="dt-pokemon-picker">
                                    {myPokemon.map(p => (
                                      <button
                                        key={p.uid}
                                        className={`dt-poke-pick${selectedCollateral === p.uid ? ' dt-poke-pick-sel' : ''}`}
                                        onClick={() => setSelectedCollateral(selectedCollateral === p.uid ? null : p.uid)}
                                      >
                                        {p.sprite && <img src={p.sprite} alt={p.name} className="dt-poke-sprite-sm" />}
                                        <span className="dt-pick-name">{p.name}</span>
                                        <span className={`dt-pick-tier ${p.packTier}`}>{p.packTier}</span>
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <button
                                className="dt-accept-btn"
                                disabled={!selectedCollateral || acceptingDT || myPokemon.length === 0}
                                onClick={() => handleAcceptDebtTrap(selectedCollateral)}
                              >
                                {acceptingDT ? 'Sealing the deal…' : '⚔️ Accept the Challenge'}
                              </button>
                            </div>
                          );
                        }
                        return null;
                      })()}
                    </div>

                    {/* Day Care */}
                    <div className="gba-section">
                      <button className="dc-toggle-btn" onClick={() => setShowDaycarePanel(p => !p)}>
                        🥚 Day Care
                        {appState.daycare?.status === 'active' && <span className="obj-active-badge">Active</span>}
                        {appState.daycare?.status === 'cooldown' && <span className="obj-cooldown-badge">Cooldown</span>}
                      </button>
                      {showDaycarePanel && (() => {
                        const dc = appState.daycare || initDaycare();
                        if (dc.status === 'cooldown') {
                          const daysLeft = dc.cooldownUntil ? Math.max(0, daysBetween(todayString(), dc.cooldownUntil)) : 0;
                          return (
                            <div className="dc-panel dc-cooldown">
                              <div className="dc-header">
                                <span className="dc-icon">😴</span>
                                <span className="dc-title">Day Care</span>
                                <span className="dc-status-badge dc-status-cooldown">Cooldown</span>
                              </div>
                              <div className="dc-cooldown-msg">Next Pokémon available in <strong>{daysLeft} day{daysLeft !== 1 ? 's' : ''}</strong></div>
                            </div>
                          );
                        }
                        if (dc.status === 'active') {
                          const accum = dc.stepsAccumulated || 0;
                          const pct = Math.min(100, (accum / 50000) * 100);
                          const daysElapsed = daysBetween(dc.startDate, todayString());
                          const daysLeft = Math.max(0, 10 - daysElapsed);
                          return (
                            <div className="dc-panel dc-active">
                              <div className="dc-header">
                                {dc.pokemon?.sprite && <img src={dc.pokemon.sprite} alt={dc.pokemon.name} className="dc-poke-sprite" />}
                                <div className="dc-poke-info">
                                  <div className="dc-poke-name">{dc.pokemon?.name}</div>
                                  <div className="dc-poke-sub">friend's Pokémon · not yours</div>
                                </div>
                                <span className="dc-status-badge dc-status-active">Active</span>
                              </div>
                              <div className="dc-progress-row">
                                <span className="dc-progress-label">{accum.toLocaleString()} / 50,000 steps</span>
                                <span className="dc-days-label">{daysLeft}d left</span>
                              </div>
                              <div className="dc-bar"><div className="dc-bar-fill" style={{ width: `${pct.toFixed(1)}%` }} /></div>
                              <div className="dc-reward-row">🎁 Reward: <strong>1× Rare Pack</strong> on success</div>
                            </div>
                          );
                        }
                        // available
                        return (
                          <div className="dc-panel dc-available">
                            <div className="dc-header">
                              <span className="dc-icon">🥚</span>
                              <span className="dc-title">Day Care</span>
                              <span className="dc-status-badge dc-status-ready">Ready</span>
                            </div>
                            <div className="dc-available-desc">
                              A friend's Pokémon needs training. Walk 50,000 steps in 10 days — earn a Rare Pack.
                            </div>
                            <div className="dc-rules">
                              <div>📅 10 days max</div>
                              <div>👟 50,000 total steps</div>
                              <div>🎁 Rare Pack on success</div>
                              <div>😴 3-day cooldown on failure</div>
                            </div>
                            <button
                              className="dc-start-btn"
                              onClick={handleStartDaycare}
                              disabled={startingDaycare}
                            >
                              {startingDaycare ? 'Loading Pokémon…' : '🤝 Start Day Care'}
                            </button>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Month badges — nine grades, last in Ongoing after Day Care */}
                    {Object.entries(MONTH_BADGES).map(([key, cfg]) => {
                      const today = todayString();
                      const thisMonth = today.slice(0, 7);
                      // visible before it starts counting, so the rules read early
                      const notStarted = thisMonth < MONTH_BADGE_START;
                      const liveMonth = notStarted ? MONTH_BADGE_START : thisMonth;
                      const prevMonth = addDays(`${thisMonth}-01`, -1).slice(0, 7);
                      const st = monthBadgeStatus(appState, liveMonth, cfg, today);

                      // Claimable the moment it lands. Rewards are cumulative totals, so
                      // climbing to a higher badge later owes only the difference — the
                      // base is never paid twice.
                      const prevMonthOk = !notStarted && prevMonth >= MONTH_BADGE_START ? prevMonth : null;
                      const prevStatus = prevMonthOk ? monthBadgeStatus(appState, prevMonthOk, cfg, today) : null;
                      const claimedIn = m => (appState.monthBadges?.[m] || []).includes(key);
                      const canClaim = m => {
                        const list = appState.monthBadges?.[m] || [];
                        return !list.includes(key) && cfg.rank > paidSoFar(list).rank;
                      };
                      const payable =
                        (st.done && !notStarted && canClaim(liveMonth)) ? liveMonth
                        : (prevStatus?.done && canClaim(prevMonthOk)) ? prevMonthOk
                        : null;
                      const claimedMonth = claimedIn(liveMonth) ? liveMonth
                        : (prevMonthOk && claimedIn(prevMonthOk) ? prevMonthOk : null);
                      // earned, but a higher grade already took this month's pay
                      const supersededBy = !payable && !claimedMonth && st.done && !notStarted
                        ? paidSoFar(appState.monthBadges?.[liveMonth] || []).best : null;

                      const open = openBadgePanel === key;
                      const goal = st.goal;
                      const nextStart = addDays(`${liveMonth}-${monthDayCount(liveMonth)}`, 1);
                      const wonMonths = badgeMonthsWon(appState, cfg, today);
                      const pct = Math.min(100, Math.round((st.clear / goal) * 100));
                      const claiming = claimingBadge === `badge-${key}-${payable}`;
                      return (
                        <div className={`gba-section mb mb-${key}`} key={key}>
                          <button className="mb-toggle" onClick={() => setOpenBadgePanel(o => (o === key ? null : key))}>
                            <span className="mb-medal">{cfg.icon}</span>
                            <span className="mb-head">
                              <span className="mb-name">{cfg.title}</span>
                              <span className="mb-sub">{cfg.rule}</span>
                            </span>
                            {notStarted ? <span className="mb-pill">Starts {MONTH_NAMES[Number(MONTH_BADGE_START.slice(5, 7)) - 1]}</span>
                              : payable ? <span className="mb-pill mb-pill-go">Claim</span>
                              : supersededBy ? <span className="mb-pill">Covered</span>
                              : claimedMonth ? <span className="mb-pill mb-pill-wait">Claimed</span>
                              : st.alive ? <span className="mb-pill">{st.clear}/{goal}{cfg.big ? ` · ${st.big}/${cfg.big}` : ''}</span>
                              : <span className="mb-pill mb-pill-dead">Over</span>}
                          </button>

                          {open && (
                            <div className="mb-body">
                              {!notStarted && (
                                <>
                                  <div className="mb-boxes">
                                    <div className="mb-box">
                                      <span className="mb-k">Month</span>
                                      <span className="mb-v">{MONTH_NAMES[Number(liveMonth.slice(5, 7)) - 1]}</span>
                                      <span className="mb-s">{liveMonth.slice(0, 4)}</span>
                                    </div>
                                    <div className="mb-box">
                                      <span className="mb-k">{cfg.everyDay ? 'Clear' : 'Hit'}</span>
                                      <span className="mb-v">{st.clear}<i>/{goal}</i></span>
                                      <span className="mb-s">at {fmtNum(cfg.min)}</span>
                                    </div>
                                    {cfg.big ? (
                                      <div className="mb-box">
                                        <span className="mb-k">15K days</span>
                                        <span className={`mb-v${st.alive ? '' : ' mb-v-dead'}`}>{st.big}<i>/{cfg.big}</i></span>
                                        <span className="mb-s">
                                          {st.bigOk ? 'met' : !st.alive ? 'out of reach' : `${cfg.big - st.big} to go`}
                                        </span>
                                      </div>
                                    ) : (
                                      <div className="mb-box">
                                        <span className="mb-k">Status</span>
                                        <span className={`mb-v${st.alive ? '' : ' mb-v-dead'}`}>
                                          {!st.alive ? 'Over' : st.bodyOk ? 'Earned' : 'Open'}
                                        </span>
                                        <span className="mb-s">
                                          {!st.alive ? 'retry on the 1st'
                                            : st.bodyOk ? 'ready'
                                            : `${Math.max(0, goal - st.clear)} to go`}
                                        </span>
                                      </div>
                                    )}
                                  </div>

                                  <div className="mb-bar">
                                    <div className="mb-fill" style={{ width: `${st.alive ? pct : 100}%` }} />
                                  </div>
                                  <div className="mb-stat">
                                    {!st.alive
                                      ? st.miss
                                        ? <span className="mb-dead">Broke on {fmtDMY(st.miss.date)} — {fmtFull(st.miss.steps)} steps</span>
                                        : <span className="mb-dead">
                                            {st.big} of {cfg.big} 15K days with {st.bigChances} day{st.bigChances === 1 ? '' : 's'} left — out of reach
                                          </span>
                                      : cfg.everyDay
                                      ? (st.lowest
                                          ? <>Lowest so far <b>{fmtFull(st.lowest.steps)}</b> on {fmtDMY(st.lowest.date)}</>
                                          : <>Nothing logged yet this month</>)
                                      : <><b>{st.clear}</b> day{st.clear === 1 ? '' : 's'} at {fmtNum(cfg.min)} — a missed day costs nothing here.</>}
                                  </div>
                                </>
                              )}

                              {notStarted && (
                                <div className="mb-stat">
                                  Opens with {monthLabel(MONTH_BADGE_START)} · {cfg.rule}.
                                </div>
                              )}

                              <div className="mb-reward">
                                <span className="mb-k">Reward</span>
                                <span className="mb-chips">
                                  {Object.entries(cfg.grant).map(([t, n]) => (
                                    <span className={`mb-chip mb-chip-${t}`} key={t}>{n} {t}</span>
                                  ))}
                                  {cfg.freeEvolutions > 0 && (
                                    <span className="mb-chip mb-chip-evo" title={FREE_EVO_WHERE}>
                                      {freeEvoLabel(cfg.freeEvolutions)}
                                    </span>
                                  )}
                                </span>
                                {cfg.freeEvolutions > 0 && <span className="rw-where">{FREE_EVO_WHERE}</span>}
                              </div>

                              {supersededBy && (
                                <div className="mb-covered">
                                  Earned, but {MONTH_BADGES[supersededBy].icon} {MONTH_BADGES[supersededBy].title} was
                                  already claimed this month — its reward includes this one.
                                </div>
                              )}

                              {claimedMonth && (
                                <div className="mb-covered">
                                  Claimed for {monthLabel(claimedMonth)}. Next attempt starts <b>{fmtDMY(nextStart)}</b>.
                                </div>
                              )}

                              {payable && (
                                <button className="mb-claim" disabled={claiming} onClick={() => handleClaimMonthBadge(key, payable)}>
                                  {claiming ? 'Opening the cards…' : `${cfg.icon}  ${monthLabel(payable)} — claim`}
                                </button>
                              )}

                              {badgeReveal?.key === key && (
                                <RewardCardStack
                                  cards={badgeReveal.cards}
                                  title={`${cfg.icon} ${monthLabel(badgeReveal.month)}`}
                                  onDone={() => setBadgeReveal(null)}
                                />
                              )}

                              {wonMonths.length > 0 && (
                                <>
                                  <button className="mb-won-toggle" onClick={() => setOpenBadgeHistory(h => (h === key ? null : key))}>
                                    Months cleared · {wonMonths.length}
                                    <span className="log-section-chevron">{openBadgeHistory === key ? '▲' : '▼'}</span>
                                  </button>
                                  {openBadgeHistory === key && (
                                    <div className="mb-won-list">
                                      {wonMonths.map(m => {
                                        const taken = (appState.monthBadges?.[m] || []).includes(key);
                                        const haul = appState.monthBadgeHaul?.[m]?.[key];
                                        const openRow = openBadgeMonth === `${key}:${m}`;
                                        return (
                                          <div key={m}>
                                            <button
                                              className="mb-won-row mb-won-btn"
                                              onClick={() => setOpenBadgeMonth(v => (v === `${key}:${m}` ? null : `${key}:${m}`))}
                                            >
                                              <span>{monthLabel(m)}</span>
                                              {taken ? <i className="mb-won-paid">claimed</i> : <i className="mb-won-open">unclaimed</i>}
                                              <span className="log-section-chevron">{openRow ? '▲' : '▼'}</span>
                                            </button>
                                            {openRow && (
                                              <div className="mb-haul">
                                                {!taken ? (
                                                  <div className="mb-haul-none">Not claimed yet — nothing received.</div>
                                                ) : !haul ? (
                                                  // claimed before the haul was recorded
                                                  <div className="mb-haul-none">Claimed, but the list wasn't recorded at the time.</div>
                                                ) : (
                                                  <>
                                                    {haul.pokemon.map((pk, i) => (
                                                      <div className="mb-haul-row" key={i}>
                                                        <img src={pokemonSpriteUrl(pk.dexId)} alt="" loading="lazy" />
                                                        <span className="mb-haul-name">{pk.name}</span>
                                                        <span className={`vt-tier vt-tier-${pk.tier}`}>
                                                          {pk.tier.charAt(0).toUpperCase() + pk.tier.slice(1)}
                                                        </span>
                                                      </div>
                                                    ))}
                                                    {haul.freeEvolutions > 0 && (
                                                      <div className="mb-haul-row mb-haul-evo">
                                                        <span className="mb-haul-ticket">🎟</span>
                                                        <span className="mb-haul-name">{freeEvoLabel(haul.freeEvolutions)}</span>
                                                        <span className="vt-tier vt-tier-evo">PC</span>
                                                      </div>
                                                    )}
                                                    {haul.pokemon.length === 0 && haul.freeEvolutions === 0 && (
                                                      <div className="mb-haul-none">Nothing owed — a higher badge had already paid.</div>
                                                    )}
                                                  </>
                                                )}
                                              </div>
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </>
                              )}

                              <div className="mb-note">
                                Rewards are totals — climbing to a higher badge later pays only the difference.
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}

                    <div className="obj-category-label" style={{ marginTop: 10 }}>Manual Update</div>

                    {/* Weight Loss */}
                    <div className="gba-section">
                      <button className="weight-toggle-btn" onClick={() => setShowWeightPanel(p => !p)}>
                        ⚖️ Weight Loss
                        {appState.weight?.lastKg !== null && <span className="obj-active-badge">Active</span>}
                      </button>
                      {showWeightPanel && (() => {
                        const w = appState.weight || initWeight();
                        const buddyPoke = appState.buddy ? appState.pokemon.find(p => p.uid === appState.buddy) : null;
                        const hist = w.history || [];
                        const bands = calcBollinger(hist);
                        const daysLogged = hist.length;
                        const daysToActivate = Math.max(0, 7 - daysLogged);
                        return (
                          <div className="wt-panel">
                            {/* Current weight hero */}
                            <div className="wt-hero">
                              <div className="wt-hero-left">
                                <div className="wt-hero-label">Current Weight</div>
                                <div className="wt-hero-value">{w.lastKg !== null ? `${w.lastKg} kg` : '—'}</div>
                                {w.lastChangeDate && <div className="wt-hero-date">{w.lastChangeDate}</div>}
                              </div>
                              <div className="wt-hero-right">
                                <div className="wt-hero-label">Days Logged</div>
                                <div className="wt-hero-days">{daysLogged}</div>
                                <div className="wt-hero-label">{bands ? '🟢 Bands Active' : `${daysToActivate}d to activate`}</div>
                              </div>
                            </div>

                            {/* Graph */}
                            <WeightGraph history={hist} />

                            {/* Band stats */}
                            {bands ? (
                              <div className="wt-bands">
                                <div className="wt-band wt-band-upper">
                                  <div className="wt-band-label">▲ Resistance</div>
                                  <div className="wt-band-value">{bands.upper} kg</div>
                                  <div className="wt-band-sub">buddy −50% above</div>
                                </div>
                                <div className="wt-band wt-band-mid">
                                  <div className="wt-band-label">— 7-day avg</div>
                                  <div className="wt-band-value">{bands.middle} kg</div>
                                  <div className="wt-band-sub">safe zone</div>
                                </div>
                                <div className="wt-band wt-band-lower">
                                  <div className="wt-band-label">▼ Support</div>
                                  <div className="wt-band-value">{bands.lower} kg</div>
                                  <div className="wt-band-sub">epic pack below</div>
                                </div>
                              </div>
                            ) : daysLogged > 0 && (
                              <div className="wt-bands-pending">
                                Log {daysToActivate} more day{daysToActivate !== 1 ? 's' : ''} to unlock Bollinger Bands — no penalties until then
                              </div>
                            )}

                            {/* Input */}
                            <div className="wt-input-row">
                              <input
                                className="wt-input"
                                type="number"
                                step="0.1"
                                min="30"
                                max="300"
                                placeholder="Today's weight (kg)"
                                value={weightInput}
                                onChange={e => setWeightInput(e.target.value)}
                                onKeyDown={e => e.key === 'Enter' && handleLogWeight()}
                              />
                              <button className="wt-submit-btn" onClick={handleLogWeight} disabled={!weightInput}>Log</button>
                            </div>
                            {weightInput && !isNaN(parseFloat(weightInput)) && (
                              <div className="wt-preview">Recording as <strong>{Math.round(parseFloat(weightInput) * 10) / 10} kg</strong></div>
                            )}
                            {weightResult && (
                              <div className={`wt-result wt-result-${weightResult.type}`}>
                                {weightResult.type === 'recorded' && weightResult.daysLeft > 0 && `✓ ${weightResult.kg} kg saved — ${weightResult.daysLeft} more day${weightResult.daysLeft !== 1 ? 's' : ''} to activate bands`}
                                {weightResult.type === 'recorded' && !weightResult.daysLeft && `✓ First entry: ${weightResult.kg} kg`}
                                {weightResult.type === 'band-ok' && `✓ ${weightResult.kg} kg — safe, within ${weightResult.lower}–${weightResult.upper} kg`}
                                {weightResult.type === 'band-loss' && `🎉 Below support! ${weightResult.kg} kg < ${weightResult.lower} → epic pack earned!`}
                                {weightResult.type === 'band-gain' && `😬 Above resistance! ${weightResult.kg} kg > ${weightResult.upper} → buddy lost 50% steps`}
                                {weightResult.type === 'band-gain-nobuddy' && `⚠ Above resistance — set a buddy to apply penalties`}
                              </div>
                            )}
                            {buddyPoke && (
                              <div className="wt-buddy-note">🐾 {buddyPoke.name} · {fmtNum(buddyPoke.buddySteps || 0)} buddy steps</div>
                            )}
                          </div>
                        );
                      })()}
                    </div>

                    {/* Water Intake */}
                    <div className="gba-section">
                      <button className="water-toggle-btn" onClick={() => setShowWaterPanel(p => !p)}>
                        Water Intake
                        {(() => {
                          const w = appState.water;
                          const today = todayString();
                          if (w?.pendingReward) return <span className="obj-active-badge">🎉 Reward!</span>;
                          if (w?.todayDate === today && (w.todayMl || 0) >= WATER_GOAL_ML) return <span className="obj-updated-badge">Goal Met ✓</span>;
                          if ((w?.streak || 0) > 0) return <span className="obj-pending-badge">{w.streak}d streak</span>;
                          return null;
                        })()}
                      </button>
                      {showWaterPanel && (() => {
                        const w = appState.water || initWater();
                        const today = todayString();
                        const todayMl = w.todayDate === today ? (w.todayMl || 0) : 0;
                        const pct = Math.min(100, (todayMl / WATER_GOAL_ML) * 100);
                        const goalMet = todayMl >= WATER_GOAL_ML;
                        const pendingMilestone = w.pendingReward ? WATER_MILESTONES.find(m => m.days === w.pendingReward) : null;
                        const nextMilestone = WATER_MILESTONES.find(m => m.days > (w.milestonesCleared || 0) && m.days > w.streak);
                        return (
                          <div className="water-panel">
                            {/* Streak + next milestone */}
                            <div className="water-streak-row">
                              <span className="water-streak-count">💧 {w.streak} day streak</span>
                              {nextMilestone && <span className="water-next-ms">Next: day {nextMilestone.days}</span>}
                            </div>

                            {/* Pending reward banner */}
                            {pendingMilestone && (
                              <div className="water-milestone-banner">
                                <div className="water-ms-title">🎉 {w.pendingReward}-Day Streak!</div>
                                <div className="water-ms-reward-label">{waterRewardLabel(pendingMilestone.reward)}</div>
                                <div className="water-ms-actions">
                                  <button className="fast-claim-btn" onClick={handleClaimWaterReward}>Claim (streak → {w.streak - w.pendingReward}d)</button>
                                  <button className="fast-skip-btn" onClick={handleContinueWaterStreak}>Continue Streak</button>
                                </div>
                              </div>
                            )}

                            {/* Today's progress */}
                            <div className="water-goal-label">Today: {todayMl} ml / {WATER_GOAL_ML} ml</div>
                            <div className="water-bar-wrap">
                              <div className="water-bar">
                                <div className="water-bar-fill" style={{ width: `${pct}%` }} />
                              </div>
                              {goalMet && <span className="water-bar-check">✓</span>}
                            </div>

                            {/* Quick-add buttons */}
                            <div className="water-quick-row">
                              {[250, 300, 500, 750].map(ml => (
                                <button key={ml} className="water-quick-btn" onClick={() => handleLogWater(ml)}>+{ml}ml</button>
                              ))}
                            </div>

                            {/* Custom amount */}
                            <div className="water-custom-row">
                              <input
                                className="wt-input"
                                type="number"
                                placeholder="Custom ml"
                                value={waterInput}
                                onChange={e => setWaterInput(e.target.value)}
                                onKeyDown={e => { if (e.key === 'Enter') { const ml = parseInt(waterInput, 10); if (!isNaN(ml) && ml > 0) { handleLogWater(ml); setWaterInput(''); } } }}
                              />
                              <button className="wt-submit-btn" onClick={() => { const ml = parseInt(waterInput, 10); if (!isNaN(ml) && ml > 0) { handleLogWater(ml); setWaterInput(''); } }} disabled={!waterInput}>Log</button>
                            </div>

                            {/* Milestones list */}
                            <div className="water-ms-list">
                              {WATER_MILESTONES.map(m => {
                                const isPending = w.pendingReward === m.days;
                                const isClearedOrPassed = (w.milestonesCleared || 0) >= m.days && !isPending;
                                return (
                                  <div key={m.days} className={`water-ms-row${isPending ? ' water-ms-pending' : isClearedOrPassed ? ' water-ms-done' : ''}`}>
                                    <span className="water-ms-day">{m.days}d</span>
                                    <span className="water-ms-lbl">{waterRewardLabel(m.reward)}</span>
                                    {isPending && <span className="water-ms-badge">Claim!</span>}
                                    {isClearedOrPassed && <span className="water-ms-badge water-ms-done-badge">✓</span>}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Timing */}
                    <div className="gba-section">
                      <button className="timing-toggle-btn" onClick={() => setShowTimingPanel(p => !p)}>
                        🕗 Timing
                        {appState.timing?.lastLogDate === todayString()
                          ? <span className="obj-updated-badge">Updated</span>
                          : (appState.timing?.streak || 0) > 0
                            ? <span className="obj-pending-badge">Pending</span>
                            : null}
                      </button>
                      {showTimingPanel && (() => {
                        const t = appState.timing || initTiming();
                        const today = todayString();
                        const loggedToday = t.lastLogDate === today;
                        const nextMilestone = TIMING_MILESTONES.find(m => m.days > t.streak && !(t.claimedMilestones || []).includes(m.days));

                        if (t.pendingReward) {
                          return (
                            <div className="fast-panel fast-rewarding">
                              <div className="fast-result-title">🎉 Milestone Reached!</div>
                              <div className="fast-result-reward">You earned a <strong>{t.pendingReward}</strong> pack!</div>
                              <button className="fast-claim-btn" onClick={handleClaimTimingReward}>Claim Pack</button>
                            </div>
                          );
                        }

                        return (
                          <div className="fast-panel fast-idle" style={{ padding: '10px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                              <span style={{ fontSize: 11, fontWeight: 800, color: '#1a1a2e' }}>No food after 8pm</span>
                              <span style={{ fontSize: 18, fontWeight: 900, color: '#0ea5e9' }}>🔥 {t.streak}</span>
                            </div>
                            {nextMilestone && (
                              <div style={{ fontSize: 9, color: '#7a7a8a', marginBottom: 8 }}>
                                Next reward: <strong>{nextMilestone.tier}</strong> pack at day {nextMilestone.days} ({nextMilestone.days - t.streak} to go)
                              </div>
                            )}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}>
                              {TIMING_MILESTONES.map(m => {
                                const done = (t.claimedMilestones || []).includes(m.days);
                                const active = t.streak >= m.days;
                                return (
                                  <div key={m.days} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 8 }}>
                                    <span style={{ color: done ? '#16a34a' : active ? '#0ea5e9' : '#ccc', fontWeight: 800 }}>{done ? '✓' : active ? '●' : '○'}</span>
                                    <span style={{ flex: 1, color: '#5a5a6a' }}>Day {m.days}</span>
                                    <span className={`records-badge records-badge-${done ? 'egg' : 'vault'}`} style={{ opacity: done ? 0.5 : 1 }}>{m.tier}</span>
                                  </div>
                                );
                              })}
                            </div>
                            <div className="fast-log-row">
                              <button
                                className={`fast-log-btn${loggedToday ? ' logged' : ''}`}
                                onClick={() => handleLogTiming()}
                                disabled={loggedToday}
                              >
                                {loggedToday ? '✓ Logged' : 'Log Clean Evening'}
                              </button>
                            </div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Treadmill Jogging */}
                    <div className="gba-section">
                      <button className="timing-toggle-btn" onClick={() => setShowTreadmillPanel(p => !p)}>
                        Treadmill Jogging
                      </button>
                      {showTreadmillPanel && (
                        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center' }}>
                            Claim after each nonstop run · same tier claimable multiple times
                          </div>
                          {TREADMILL_TIERS.map(tier => {
                            const noBuddy = tier.buddySteps > 0 && !appState.buddy;
                            return (
                              <div key={tier.mins} style={{ display: 'flex', alignItems: 'center', gap: 8, background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: '7px 8px' }}>
                                <div style={{ minWidth: 36, textAlign: 'center' }}>
                                  <div style={{ background: '#0ea5e9', color: '#fff', borderRadius: 6, fontWeight: 900, fontSize: 11, lineHeight: 1, padding: '3px 0' }}>
                                    {tier.mins}
                                  </div>
                                  <div style={{ fontSize: 7, color: '#6b7280', marginTop: 2, fontWeight: 600 }}>MIN</div>
                                </div>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  {tier.packs.rare && (
                                    <div style={{ fontSize: 8, fontWeight: 700, color: '#1a6fb5' }}>📦 1× Rare Pack</div>
                                  )}
                                  {tier.packs.common && (
                                    <div style={{ fontSize: 8, fontWeight: 700, color: '#5a5a6a' }}>📦 1× Common Pack</div>
                                  )}
                                  {tier.buddySteps > 0 && (
                                    <div style={{ fontSize: 8, fontWeight: 700, color: '#16a34a' }}>
                                      🦶 Buddy gets {tier.buddySteps.toLocaleString()} free steps
                                      {noBuddy && <span style={{ color: '#f59e0b', fontWeight: 600 }}> (no buddy set)</span>}
                                    </div>
                                  )}
                                </div>
                                {treadmillConfirming === tier.mins ? (
                                  <button
                                    style={{ padding: '6px 10px', background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 900, fontSize: 9, cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 1px 3px rgba(0,0,0,0.2)' }}
                                    onClick={() => {
                                      clearTimeout(treadmillConfirmTimer.current);
                                      setTreadmillConfirming(null);
                                      handleClaimTreadmill(tier);
                                    }}
                                  >
                                    ✓ Confirm
                                  </button>
                                ) : (
                                  <button
                                    style={{ padding: '6px 10px', background: 'linear-gradient(135deg, #16a34a, #15803d)', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 9, cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 1px 3px rgba(0,0,0,0.15)' }}
                                    onClick={() => {
                                      clearTimeout(treadmillConfirmTimer.current);
                                      setTreadmillConfirming(tier.mins);
                                      treadmillConfirmTimer.current = setTimeout(() => setTreadmillConfirming(null), 4000);
                                    }}
                                  >
                                    Claim
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Treadmill Incline */}
                    <div className="gba-section">
                      <button className="timing-toggle-btn" onClick={() => setShowInclinePanel(p => !p)}>
                        Treadmill Incline
                      </button>
                      {showInclinePanel && (
                        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center' }}>
                            Claim after each nonstop incline session · same tier claimable multiple times
                          </div>
                          {TREADMILL_TIERS.map(tier => {
                            const noBuddy = tier.buddySteps > 0 && !appState.buddy;
                            return (
                              <div key={tier.mins} style={{ display: 'flex', alignItems: 'center', gap: 8, background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: '7px 8px' }}>
                                <div style={{ minWidth: 36, textAlign: 'center' }}>
                                  <div style={{ background: '#7c3aed', color: '#fff', borderRadius: 6, fontWeight: 900, fontSize: 11, lineHeight: 1, padding: '3px 0' }}>
                                    {tier.mins}
                                  </div>
                                  <div style={{ fontSize: 7, color: '#6b7280', marginTop: 2, fontWeight: 600 }}>MIN</div>
                                </div>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  {tier.packs.rare && (
                                    <div style={{ fontSize: 8, fontWeight: 700, color: '#1a6fb5' }}>📦 1× Rare Pack</div>
                                  )}
                                  {tier.packs.common && (
                                    <div style={{ fontSize: 8, fontWeight: 700, color: '#5a5a6a' }}>📦 1× Common Pack</div>
                                  )}
                                  {tier.buddySteps > 0 && (
                                    <div style={{ fontSize: 8, fontWeight: 700, color: '#16a34a' }}>
                                      🦶 Buddy gets {tier.buddySteps.toLocaleString()} free steps
                                      {noBuddy && <span style={{ color: '#f59e0b', fontWeight: 600 }}> (no buddy set)</span>}
                                    </div>
                                  )}
                                </div>
                                {inclineConfirming === tier.mins ? (
                                  <button
                                    style={{ padding: '6px 10px', background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 900, fontSize: 9, cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 1px 3px rgba(0,0,0,0.2)' }}
                                    onClick={() => {
                                      clearTimeout(inclineConfirmTimer.current);
                                      setInclineConfirming(null);
                                      handleClaimIncline(tier);
                                    }}
                                  >
                                    ✓ Confirm
                                  </button>
                                ) : (
                                  <button
                                    style={{ padding: '6px 10px', background: 'linear-gradient(135deg, #7c3aed, #6d28d9)', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 9, cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 1px 3px rgba(0,0,0,0.15)' }}
                                    onClick={() => {
                                      clearTimeout(inclineConfirmTimer.current);
                                      setInclineConfirming(tier.mins);
                                      inclineConfirmTimer.current = setTimeout(() => setInclineConfirming(null), 4000);
                                    }}
                                  >
                                    Claim
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Distance Run */}
                    <div className="gba-section">
                      <button className="timing-toggle-btn" onClick={() => setShowDistancePanel(p => !p)}>
                        Distance Covered by Workout
                      </button>
                      {showDistancePanel && (() => {
                        const kmVal = parseFloat(distanceInput);
                        const previewTier = !isNaN(kmVal) && kmVal > 0 ? ([...DISTANCE_TIERS].reverse().find(t => kmVal >= t.km) || null) : null;
                        return (
                          <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center' }}>
                              Highest qualifying tier auto-claimed · total distance tracked
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                              {DISTANCE_TIERS.map(t => (
                                <div key={t.km} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, color: '#6b7280', background: '#f8fafc', borderRadius: 5, padding: '3px 7px' }}>
                                  <span style={{ fontWeight: 700, color: '#8b5cf6' }}>{t.km}km</span>
                                  <span>{t.buddySteps.toLocaleString()} buddy steps{t.packs.common ? ' + 1 common pack' : ''}</span>
                                </div>
                              ))}
                            </div>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <input
                                type="number"
                                min="0"
                                step="0.1"
                                placeholder="km ran (e.g. 4.5)"
                                value={distanceInput}
                                onChange={e => setDistanceInput(e.target.value)}
                                onKeyDown={e => e.key === 'Enter' && handleClaimDistance()}
                                style={{ flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid #d1d5db', fontSize: 11, outline: 'none' }}
                              />
                              <button
                                onClick={handleClaimDistance}
                                disabled={isNaN(kmVal) || kmVal <= 0}
                                style={{ padding: '6px 12px', background: (isNaN(kmVal) || kmVal <= 0) ? '#e2e8f0' : 'linear-gradient(135deg, #8b5cf6, #7c3aed)', color: (isNaN(kmVal) || kmVal <= 0) ? '#9ca3af' : '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: (isNaN(kmVal) || kmVal <= 0) ? 'default' : 'pointer' }}
                              >
                                Log
                              </button>
                            </div>
                            {previewTier && (
                              <div style={{ fontSize: 8, color: '#7c3aed', fontWeight: 700, background: '#f5f3ff', borderRadius: 6, padding: '4px 8px' }}>
                                Will claim: {previewTier.km}km tier · buddy +{previewTier.buddySteps.toLocaleString()} steps{previewTier.packs.common ? ' + 1 common pack' : ''}
                                {!appState.buddy && ' (no buddy set)'}
                              </div>
                            )}
                            {!isNaN(kmVal) && kmVal > 0 && !previewTier && (
                              <div style={{ fontSize: 8, color: '#9ca3af', fontWeight: 600, padding: '2px 0' }}>Below 1km — distance logged, no tier reward</div>
                            )}
                          </div>
                        );
                      })()}
                    </div>

                    {/* Fasting Challenge */}
                    <div className="gba-section">
                      <button className="fast-toggle-btn" onClick={() => setShowFastingPanel(p => !p)}>
                        Fasting Challenge
                        {appState.fasting?.active?.status === 'running' && (
                          appState.fasting.active.lastLogDate === addDays(todayString(), -1)
                            ? <span className="obj-updated-badge">Updated</span>
                            : <span className="obj-pending-badge">Pending</span>
                        )}
                      </button>
                      {showFastingPanel && (() => {
                        const fasting = appState.fasting;
                        const fa = fasting?.active;
                        const today = todayString();

                        // Pending preview (generated, not yet accepted)
                        if (fastingPending) {
                          return (
                            <div className="fast-panel fast-preview">
                              <div className="fast-preview-row">
                                <span className="fast-preview-tier fast-tier-badge fast-tier-badge-{fastingPending.tier}">{fastingPending.tier.toUpperCase()}</span>
                                <span className="fast-preview-challenge">{fastingPending.hours}hr fasts × {fastingPending.days} days</span>
                              </div>
                              <div className="fast-preview-sub">
                                {fastingPending.tier === 'hard'
                                  ? `${fastingPending.graceDays} grace days allowed — exceed them and the penalty hits`
                                  : `1 grace day — miss more than 1 day and it's over`}
                              </div>
                              <div className="fast-info-row fast-reward-row">
                                <span className="fast-info-label">🎁 Reward</span>
                                <span className="fast-info-val">{fastingPending.reward.label}</span>
                              </div>
                              {fastingPending.tier === 'hard' && fastingPending.bonusReward && (
                                <div className="fast-info-row" style={{ background: 'rgba(99,102,241,0.06)', borderRadius: 6, padding: '4px 8px' }}>
                                  <span className="fast-info-label">⭐ No-Grace Bonus</span>
                                  <span className="fast-info-val">{fastingPending.bonusReward.label}</span>
                                </div>
                              )}
                              <div className="fast-info-row fast-penalty-row">
                                <span className="fast-info-label">⚠ Penalty</span>
                                <span className="fast-info-val">{fastingPending.penalty.label}</span>
                              </div>
                              <div className="fast-preview-actions">
                                <button className="fast-accept-btn" onClick={handleAcceptFasting}>Accept Challenge</button>
                                <button className="fast-decline-btn" onClick={() => setFastingPending(null)}>Decline</button>
                              </div>
                            </div>
                          );
                        }

                        // Active running challenge
                        if (fa?.status === 'running') {
                          const pct = Math.min(100, (fa.fastsCompleted / fa.days) * 100);
                          const yesterday = addDays(today, -1);
                          const loggedYesterday = fa.lastLogDate === yesterday;
                          return (
                            <div className="fast-panel fast-active">
                              <div className="fast-active-header">
                                <span className={`fast-tier-badge fast-tier-badge-${fa.tier}`}>{fa.tier.toUpperCase()}</span>
                                <span className="fast-active-count">{fa.fastsCompleted} / {fa.days} fasts</span>
                              </div>
                              <div className="loan-bar fast-bar">
                                <div className="loan-bar-fill fast-bar-fill" style={{ width: `${pct}%` }} />
                              </div>
                              <div className="fast-active-detail">⏱ {fa.hours}hr fasts required</div>
                              <div className="fast-active-detail">🛡 {fa.graceDays - (fa.missedDays || 0)} grace day{fa.graceDays - (fa.missedDays || 0) !== 1 ? 's' : ''} remaining</div>
                              {fa.tier === 'hard' && fa.bonusReward && (fa.missedDays || 0) === 0 && (
                                <div className="fast-active-detail" style={{ color: '#6366f1', fontWeight: 700 }}>⭐ No-grace bonus still active!</div>
                              )}
                              <div className="fast-info-row fast-reward-row">
                                <span className="fast-info-label">🎁</span>
                                <span className="fast-info-val">{fa.reward.label}</span>
                              </div>
                              <div className="fast-info-row fast-penalty-row">
                                <span className="fast-info-label">⚠</span>
                                <span className="fast-info-val">{fa.penalty.label}</span>
                              </div>
                              <div className="fast-log-row">
                                <button
                                  className={`fast-log-btn${loggedYesterday ? ' logged' : ''}`}
                                  onClick={() => handleLogFast(yesterday)}
                                  disabled={loggedYesterday}
                                >
                                  {loggedYesterday ? '✓ Logged' : '+ Log Fast'}
                                </button>
                              </div>
                            </div>
                          );
                        }

                        // Rewarding state (all fasts done)
                        if (fa?.status === 'rewarding') {
                          const reward = fa.reward;
                          const needsEvoPicker = false;
                          const needsBuddyPicker = reward.type === 'buddySteps';
                          const needsPicker = needsBuddyPicker;
                          const pickerPoke = appState.pokemon;
                          return (
                            <div className="fast-panel fast-rewarding">
                              <div className="fast-result-title">🎉 Challenge Complete!</div>
                              <div className="fast-result-reward">{reward.label}</div>
                              {fa.tier === 'hard' && fa.bonusReward && (fa.missedDays || 0) === 0 && (
                                <div className="fast-result-reward" style={{ color: '#6366f1' }}>⭐ Bonus: {fa.bonusReward.label}</div>
                              )}
                              {needsPicker && !fastingPickedPoke && (
                                <div className="fast-poke-picker">
                                  <div className="fast-picker-label">
                                    Choose which Pokémon gets the buddy steps:
                                  </div>
                                  {pickerPoke.length === 0 ? (
                                    <div className="fast-no-team">No Pokémon caught yet</div>
                                  ) : (
                                    <div className="fast-poke-grid">
                                      {pickerPoke.map(p => (
                                        <button key={p.uid} className="fast-poke-pick-btn" onClick={() => setFastingPickedPoke(p.uid)}>
                                          {p.sprite && <img src={p.sprite} alt={p.name} className="fast-poke-pick-sprite" />}
                                          <span className="fast-poke-pick-name">{p.name}</span>
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                              {(!needsPicker || fastingPickedPoke) && (
                                <button
                                  className="fast-claim-btn"
                                  onClick={() => handleClaimFastingReward(fastingPickedPoke)}
                                >
                                  ✨ Claim Reward
                                </button>
                              )}
                            </div>
                          );
                        }

                        // Done state
                        if (fa?.status === 'done') {
                          return (
                            <div className="fast-panel fast-done">
                              <div className="fast-result-title">✅ Reward claimed!</div>
                              <div className="fast-result-sub">
                                {fa.tier !== 'hard' ? `${fa.tier === 'easy' ? 'Medium' : 'Hard'} tier unlocked!` : 'All tiers completed!'}
                              </div>
                              <button className="fast-dismiss-btn" onClick={handleDismissFastingResult}>Start new challenge</button>
                            </div>
                          );
                        }

                        // Failed state
                        if (fa?.status === 'failed') {
                          return (
                            <div className="fast-panel fast-failed">
                              <div className="fast-result-title">❌ Challenge Failed</div>
                              <div className="fast-result-penalty">{fa.penalty.label}</div>
                              <button className="fast-dismiss-btn" onClick={handleDismissFastingResult}>Try Again</button>
                            </div>
                          );
                        }

                        // Idle — pick a tier
                        return (
                          <div className="fast-panel fast-idle">
                            <div className="fast-idle-title">Choose a difficulty</div>
                            <div className="fast-tier-btns">
                              {['easy', 'medium', 'hard'].map(tier => {
                                const unlocked = fasting?.unlockedTiers?.includes(tier);
                                const completed = fasting?.completedTiers?.includes(tier);
                                return (
                                  <button
                                    key={tier}
                                    className={`fast-tier-btn fast-tier-btn-${tier}${!unlocked ? ' fast-locked' : ''}`}
                                    onClick={() => unlocked && handleGenerateFasting(tier)}
                                    disabled={!unlocked}
                                  >
                                    <span className="fast-tier-btn-label">{tier}</span>
                                    {!unlocked && <span className="fast-tier-lock">🔒</span>}
                                    {completed && <span className="fast-tier-done">✓</span>}
                                  </button>
                                );
                              })}
                            </div>
                            <div className="fast-idle-hint">A challenge, reward, and penalty are generated on pick — you decide whether to accept.</div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Sugar Control */}
                    <div className="gba-section">
                      <button className="sugar-toggle-btn" onClick={() => setShowSugarPanel(p => !p)}>
                        Sugar Control
                        {appState.sugar?.active?.status === 'running' && (
                          appState.sugar.active.lastLogDate === addDays(todayString(), -1)
                            ? <span className="obj-updated-badge">Updated</span>
                            : <span className="obj-pending-badge">Pending</span>
                        )}
                      </button>
                      {showSugarPanel && (() => {
                        const sugar = appState.sugar;
                        const sa = sugar?.active;
                        const today = todayString();

                        if (sugarPending) {
                          return (
                            <div className="fast-panel fast-preview">
                              <div className="fast-preview-row">
                                <span className={`fast-tier-badge fast-tier-badge-${sugarPending.tier}`}>{sugarPending.tier.toUpperCase()}</span>
                                <span className="fast-preview-challenge">Under {sugarPending.limitGrams}g × {sugarPending.days} days</span>
                              </div>
                              <div className="fast-preview-sub">Complete within {sugarPending.window} days of starting</div>
                              <div className="fast-info-row fast-reward-row">
                                <span className="fast-info-label">🎁 Reward</span>
                                <span className="fast-info-val">{sugarPending.reward.label}</span>
                              </div>
                              <div className="fast-info-row fast-penalty-row">
                                <span className="fast-info-label">⚠ Penalty</span>
                                <span className="fast-info-val">{sugarPending.penalty.label}</span>
                              </div>
                              <div className="fast-preview-actions">
                                <button className="fast-accept-btn" onClick={handleAcceptSugar}>Accept Challenge</button>
                                <button className="fast-decline-btn" onClick={() => setSugarPending(null)}>Decline</button>
                              </div>
                            </div>
                          );
                        }

                        if (sa?.status === 'running') {
                          const windowEnd = addDays(sa.startDate, sa.window);
                          const daysLeft = Math.max(0, daysBetween(today, windowEnd));
                          const pct = Math.min(100, (sa.daysCompleted / sa.days) * 100);
                          const yesterday = addDays(today, -1);
                          const loggedYesterday = sa.lastLogDate === yesterday;
                          return (
                            <div className="fast-panel fast-active">
                              <div className="fast-active-header">
                                <span className={`fast-tier-badge fast-tier-badge-${sa.tier}`}>{sa.tier.toUpperCase()}</span>
                                <span className="fast-active-count">{sa.daysCompleted} / {sa.days} days</span>
                              </div>
                              <div className="loan-bar fast-bar">
                                <div className="loan-bar-fill fast-bar-fill" style={{ width: `${pct}%` }} />
                              </div>
                              <div className="fast-active-detail">🍬 Under {sa.limitGrams}g sugar required</div>
                              <div className="fast-active-detail">📅 {daysLeft} days left in window</div>
                              <div className="fast-info-row fast-reward-row">
                                <span className="fast-info-label">🎁</span>
                                <span className="fast-info-val">{sa.reward.label}</span>
                              </div>
                              <div className="fast-info-row fast-penalty-row">
                                <span className="fast-info-label">⚠</span>
                                <span className="fast-info-val">{sa.penalty.label}</span>
                              </div>
                              <div className="fast-log-row">
                                <button className={`fast-log-btn${loggedYesterday ? ' logged' : ''}`} onClick={() => handleLogSugar(yesterday)} disabled={loggedYesterday}>
                                  {loggedYesterday ? '✓ Logged' : '+ Log Clean Day'}
                                </button>
                              </div>
                            </div>
                          );
                        }

                        if (sa?.status === 'rewarding') {
                          const reward = sa.reward;
                          const needsEvoPicker = reward.type === 'freeEvolution' || (reward.type === 'combo' && reward.parts?.includes('freeEvolution'));
                          const needsPicker = needsEvoPicker;
                          return (
                            <div className="fast-panel fast-rewarding">
                              <div className="fast-result-title">🎉 Challenge Complete!</div>
                              <div className="fast-result-reward">{reward.label}</div>
                              {needsPicker && !sugarPickedPoke && (
                                <div className="fast-poke-picker">
                                  <div className="fast-picker-label">
                                    Choose which Pokémon to evolve:
                                  </div>
                                  {appState.pokemon.length === 0 ? (
                                    <div className="fast-no-team">No Pokémon caught yet</div>
                                  ) : (
                                    <div className="fast-poke-grid">
                                      {appState.pokemon.map(p => (
                                        <button key={p.uid} className="fast-poke-pick-btn" onClick={() => setSugarPickedPoke(p.uid)}>
                                          {p.sprite && <img src={p.sprite} alt={p.name} className="fast-poke-pick-sprite" />}
                                          <span className="fast-poke-pick-name">{p.name}</span>
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                              {(!needsPicker || sugarPickedPoke) && (
                                <button
                                  className="fast-claim-btn"
                                  disabled={freeEvolvingSugar}
                                  onClick={() => {
                                    // the free evolution only settles the challenge — the packs and
                                    // buddy steps still have to be claimed, so always do both
                                    if (needsEvoPicker && sugarPickedPoke) {
                                      handleFreeEvolveSugar(sugarPickedPoke);
                                    }
                                    handleClaimSugarReward(sugarPickedPoke);
                                  }}
                                >
                                  {freeEvolvingSugar ? 'Evolving…' : '✨ Claim Reward'}
                                </button>
                              )}
                            </div>
                          );
                        }

                        if (sa?.status === 'done') {
                          return (
                            <div className="fast-panel fast-done">
                              <div className="fast-result-title">✅ Reward claimed!</div>
                              <div className="fast-result-sub">
                                {sa.tier !== 'hard' ? `${sa.tier === 'easy' ? 'Medium' : 'Hard'} tier unlocked!` : 'All tiers completed!'}
                              </div>
                              <button className="fast-dismiss-btn" onClick={handleDismissSugarResult}>Start new challenge</button>
                            </div>
                          );
                        }

                        if (sa?.status === 'failed') {
                          return (
                            <div className="fast-panel fast-failed">
                              <div className="fast-result-title">❌ Challenge Failed</div>
                              <div className="fast-result-penalty">{sa.penalty.label}</div>
                              <button className="fast-dismiss-btn" onClick={handleDismissSugarResult}>Try Again</button>
                            </div>
                          );
                        }

                        return (
                          <div className="fast-panel fast-idle">
                            <div className="fast-idle-title">Choose a difficulty</div>
                            <div className="fast-tier-btns">
                              {['easy', 'medium', 'hard'].map(tier => {
                                const unlocked = sugar?.unlockedTiers?.includes(tier);
                                const completed = sugar?.completedTiers?.includes(tier);
                                return (
                                  <button
                                    key={tier}
                                    className={`fast-tier-btn fast-tier-btn-${tier}${!unlocked ? ' fast-locked' : ''}`}
                                    onClick={() => unlocked && handleGenerateSugar(tier)}
                                    disabled={!unlocked}
                                  >
                                    <span className="fast-tier-btn-label">{tier}</span>
                                    {!unlocked && <span className="fast-tier-lock">🔒</span>}
                                    {completed && <span className="fast-tier-done">✓</span>}
                                  </button>
                                );
                              })}
                            </div>
                            <div className="fast-idle-hint">Stay under the daily sugar limit for the required days within the window.</div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Calories */}
                    {(() => {
                      const today = todayString();
                      const cal = appState.calories || { todayDate: null, consumed: 0, burnt: 0, logged: false, history: [] };
                      const isToday = cal.todayDate === today;
                      const consumed = isToday ? (cal.consumed || 0) : 0;
                      const burnt = isToday ? (cal.burnt || 0) : 0;
                      const net = consumed - burnt;
                                      const remaining = CAL_TARGET - net;
                      const pct = Math.min(100, (net / CAL_TARGET) * 100);
                      const over = net > CAL_TARGET;
                      const logged = isToday && cal.logged;
                      return (
                        <div className="gba-section">
                          <button className="cal-toggle-btn" onClick={() => setShowCaloriesPanel(p => !p)}>
                            Calories
                            {logged ? <span className="obj-updated-badge">Logged ✓</span>
                              : over ? <span className="obj-pending-badge">{net - CAL_TARGET} over</span>
                              : consumed > 0 ? <span className="obj-pending-badge">{remaining} left</span>
                              : null}
                          </button>
                          {showCaloriesPanel && (
                            <div className="cal-panel">
                              {/* Progress bar */}
                              <div className="cal-bar-wrap">
                                <div className="cal-bar">
                                  <div className="cal-bar-fill" style={{ width: `${pct}%`, background: over ? '#ef4444' : pct > 80 ? '#f59e0b' : '#22c55e' }} />
                                </div>
                                <div className="cal-bar-labels">
                                  <span className="cal-net-label">{net} kcal net</span>
                                  <span className={`cal-remain-label${over ? ' cal-over' : ''}`}>
                                    {over ? `${net - CAL_TARGET} over limit` : `${remaining} left`}
                                  </span>
                                </div>
                              </div>

                              {/* Stats row */}
                              <div className="cal-stats-row">
                                <div className="cal-stat">
                                  <span className="cal-stat-val">{consumed}</span>
                                  <span className="cal-stat-label">consumed</span>
                                </div>
                                <div className="cal-stat-minus">−</div>
                                <div className="cal-stat">
                                  <span className="cal-stat-val">{burnt}</span>
                                  <span className="cal-stat-label">burnt</span>
                                </div>
                                <div className="cal-stat-minus">=</div>
                                <div className="cal-stat">
                                  <span className="cal-stat-val" style={{ color: over ? '#ef4444' : '#16a34a' }}>{net}</span>
                                  <span className="cal-stat-label">net</span>
                                </div>
                              </div>

                              {/* Entry inputs */}
                              <div className="cal-inputs-row">
                                <div className="cal-input-group">
                                  <label className="cal-input-label">Total consumed</label>
                                  <input
                                    type="number"
                                    className="cal-input"
                                    placeholder={String(consumed)}
                                    value={calConsumedInput}
                                    onChange={e => setCalConsumedInput(e.target.value)}
                                    onKeyDown={e => { if (e.key === 'Enter') { handleSetCalories(calConsumedInput, calBurntInput); setCalConsumedInput(''); setCalBurntInput(''); } }}
                                    min="0"
                                  />
                                </div>
                                <div className="cal-input-group">
                                  <label className="cal-input-label">Total burnt</label>
                                  <input
                                    type="number"
                                    className="cal-input"
                                    placeholder={String(burnt)}
                                    value={calBurntInput}
                                    onChange={e => setCalBurntInput(e.target.value)}
                                    onKeyDown={e => { if (e.key === 'Enter') { handleSetCalories(calConsumedInput, calBurntInput); setCalConsumedInput(''); setCalBurntInput(''); } }}
                                    min="0"
                                  />
                                </div>
                                <button className="cal-add-btn" onClick={() => { handleSetCalories(calConsumedInput, calBurntInput); setCalConsumedInput(''); setCalBurntInput(''); }}>
                                  Update
                                </button>
                              </div>

                              {/* Log day */}
                              {!logged ? (
                                <button className="cal-log-btn" onClick={handleLogCaloriesDay} disabled={consumed === 0}>
                                  Log Day · {over ? `buddy −${net - CAL_TARGET} steps` : 'buddy +2,000 steps'}
                                </button>
                              ) : (
                                <div className="cal-logged-msg">Day logged · {over ? `buddy lost ${net - CAL_TARGET} steps` : 'buddy earned 2,000 steps'}</div>
                              )}

                              {/* History */}
                              {(cal.history || []).length > 0 && (
                                <div className="cal-history">
                                  <div className="cal-history-title">History</div>
                                  {cal.history.slice(0, 7).map((h, i) => (
                                    <div key={i} className="cal-history-row">
                                      <span className="cal-history-date">{h.date}</span>
                                      <span className="cal-history-net" style={{ color: h.over > 0 ? '#ef4444' : '#16a34a' }}>{h.net} kcal</span>
                                      <span className="cal-history-result">{h.over > 0 ? `−${h.over} steps` : '+2,000 steps'}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* ── Short Term Challenges ── */}
                    {/* ── Accountability — hidden only while discontinued, never deleted ── */}
                    {!appState.rameez?.discontinued && (
                      <div className="obj-category-label" style={{ marginTop: 10 }}>Accountability</div>
                    )}

                    {(() => {
                      const r = appState.rameez || initRameez();
                      if (r.discontinued) return null;      // resumable from the challenges log
                      const today = todayString();
                      const endDate = rameezEndDate();
                      const notStarted = today < RAMEEZ_START;
                      const over = today > endDate;
                      const dayNo = notStarted ? 0 : Math.min(RAMEEZ_DAYS, daysBetween(RAMEEZ_START, today) + 1);
                      const logged = Object.keys(r.log || {}).length;
                      const loggedToday = !!r.log?.[today];
                      // weight bookends for the programme: first reading on or after the
                      // start, and the most recent one, straight from the weight log
                      const wHist = [...(appState.weight?.history || [])].sort((a, b) => (a.date < b.date ? -1 : 1));
                      const startW = wHist.find(e => e.date >= RAMEEZ_START) || null;
                      const latestW = wHist.length ? wHist[wHist.length - 1] : null;
                      const netW = startW && latestW ? latestW.kg - startW.kg : null;
                      // the form edits today unless a past day was picked from the history list
                      const editDate = rameezEditDate || today;
                      const editingPast = editDate !== today;
                      const draft = rameezDraft;
                      const val = k => {
                        // Mid-edit the draft wins outright, including '' — a <input type="time">
                        // reports '' for every incomplete keystroke.
                        if (draft && Object.prototype.hasOwnProperty.call(draft, k)) return draft[k];
                        // An auto field tracks the app. Preferring the stored copy froze it at
                        // whatever it was when the day was first saved.
                        const f = RAMEEZ_FIELDS.find(x => x.key === k);
                        if (f?.auto) {
                          const live = rameezAutoValue(appState, k, editDate);
                          if (live !== '' && live !== null && live !== undefined) return live;
                        }
                        const v = r.log?.[editDate]?.[k];
                        return (v !== undefined && v !== null && v !== '') ? v : '';
                      };
                      const setVal = (k, v) => setRameezDraft(d => {
                        if (d) return { ...d, [k]: v };
                        // Seed from the stored entry, but drop blanks. An older save can hold
                        // water:'' or steps:'', and once those are in the draft they are taken
                        // verbatim and beat the auto-filled value.
                        const seed = {};
                        Object.entries(r.log?.[editDate] || {}).forEach(([key, value]) => {
                          if (value === '' || value === null || value === undefined) return;
                          // Never seed an auto field. A stored 0 survives the blank check and
                          // would then beat the live value, so touching any field snapped
                          // steps, water and weight back to whatever was saved.
                          if (RAMEEZ_FIELDS.find(f => f.key === key)?.auto) return;
                          seed[key] = value;
                        });
                        return { ...seed, [k]: v };
                      });
                      // every elapsed day, plus any date actually logged, so a day
                      // recorded outside the official range is never invisible
                      const dateSet = new Set();
                      for (let i = 0; i < RAMEEZ_DAYS; i++) {
                        const d = addDays(RAMEEZ_START, i);
                        if (d > today) break;
                        dateSet.add(d);
                      }
                      Object.keys(r.log || {}).forEach(d => dateSet.add(d));
                      const pastDays = [...dateSet].sort().reverse().map(d => {
                        const n = daysBetween(RAMEEZ_START, d) + 1;
                        return { date: d, dayNo: n >= 1 ? n : null, entry: r.log?.[d] || null };
                      });
                      return (
                        <div className="gba-section">
                          <button className="rz-toggle-btn" onClick={() => setShowRameezPanel(p => !p)}>
                            🧭 Rameez Sir · 100 Day Fitness
                            {notStarted ? <span className="obj-active-badge">Starts {RAMEEZ_START}</span>
                              : loggedToday ? <span className="obj-updated-badge">Logged</span>
                              : <span className="obj-pending-badge">Log Today</span>}
                          </button>

                          {showRameezPanel && (
                            <div style={{ padding: '4px 0' }}>
                              {startW && (
                                <div className="rz-wrow">
                                  <div className="rz-wcell">
                                    <span className="rz-wlabel">Start</span>
                                    <span className="rz-wval">{startW.kg.toFixed(1)}<i>kg</i></span>
                                    <span className="rz-wsub">{startW.date}</span>
                                  </div>
                                  <div className="rz-warrow">→</div>
                                  <div className="rz-wcell">
                                    <span className="rz-wlabel">Current</span>
                                    <span className="rz-wval">{latestW.kg.toFixed(1)}<i>kg</i></span>
                                    <span className="rz-wsub">{latestW.date}</span>
                                  </div>
                                  <div className="rz-wcell rz-wnet" style={{
                                    background: netW <= 0 ? 'rgba(34,197,94,0.10)' : 'rgba(239,68,68,0.10)',
                                    borderColor: netW <= 0 ? 'rgba(34,197,94,0.35)' : 'rgba(239,68,68,0.35)',
                                  }}>
                                    <span className="rz-wlabel">{netW <= 0 ? 'Lost' : 'Gained'}</span>
                                    <span className="rz-wval" style={{ color: netW <= 0 ? '#15803d' : '#dc2626' }}>
                                      {Math.abs(netW).toFixed(1)}<i>kg</i>
                                    </span>
                                    <span className="rz-wsub">over {daysBetween(startW.date, latestW.date)}d</span>
                                  </div>
                                </div>
                              )}

                              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                                <div style={{ flex: 1, background: '#eef2ff', borderRadius: 6, padding: '6px 8px', border: '1px solid #c7d2fe' }}>
                                  <div style={{ fontSize: 8, color: '#3730a3', fontWeight: 700 }}>DAY</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#312e81' }}>{dayNo} / {RAMEEZ_DAYS}</div>
                                  <div style={{ fontSize: 8, color: '#6366f1' }}>ends {endDate}</div>
                                </div>
                                <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                  <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>ENTRIES</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#15803d' }}>{logged}</div>
                                  <div style={{ fontSize: 8, color: '#6b7280' }}>days recorded</div>
                                </div>
                                <div style={{ flex: 1, background: '#fffbeb', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                  <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>SHARE</div>
                                  <button className="rz-xl-btn" onClick={handleExportRameez}>⬇ Excel</button>
                                </div>
                              </div>

                              {/* finishing the 100 days unlocks every Eevee evolution */}
                              <div className={`rz-reward${over ? ' rz-reward-ready' : ''}`}>
                                <div className="rz-reward-head">
                                  <span>🏆 Reward on day {RAMEEZ_DAYS}</span>
                                  <span className="rz-reward-count">all 8 Eevee evolutions</span>
                                </div>
                                <div className="rz-reward-sprites">
                                  {EEVEELUTION_DEX_IDS.map(id => (
                                    <img
                                      key={id}
                                      src={pokemonSpriteUrl(id)}
                                      alt=""
                                      className={`rz-reward-sprite${r.rewardClaimed ? '' : ' rz-reward-locked'}`}
                                      loading="lazy"
                                    />
                                  ))}
                                </div>
                                {r.rewardClaimed ? (
                                  <div className="rz-reward-done">✓ Claimed</div>
                                ) : over ? (
                                  <button className="rz-reward-btn" onClick={handleClaimRameezReward}>
                                    🏆 100 days done — claim all 8
                                  </button>
                                ) : (
                                  <div className="rz-reward-left">
                                    {Math.max(0, RAMEEZ_DAYS - dayNo)} days to go
                                  </div>
                                )}
                              </div>

                              {/* one deliberate button — nothing is sent until it is pressed */}
                              <button
                                className={`rz-drive-btn rz-sync-${rameezSync.state}`}
                                onClick={handleSyncRameezToSheets}
                                disabled={rameezSync.state === 'syncing'}
                              >
                                {rameezSync.state === 'syncing' ? '⏳ Saving…' : '💾 Save to Google Drive'}
                              </button>
                              {rameezSync.msg && (
                                <div className={`rz-sync-msg rz-sync-msg-${rameezSync.state}`}>
                                  {rameezSync.msg}
                                  {rameezSync.state === 'ok' && (
                                    <> · <a href={RAMEEZ_SHEET_URL} target="_blank" rel="noreferrer">open sheet ↗</a></>
                                  )}
                                </div>
                              )}

                              {/* every parameter is entered by hand, mirroring Rameez's list */}
                                  {editingPast && (
                                    <div className="rz-editing">
                                      Editing {editDate}
                                      <button onClick={() => { setRameezEditDate(null); setRameezDraft(null); }}>back to today</button>
                                    </div>
                                  )}
                                  <div className="rz-table">
                                    <div className="rz-head">
                                      <span>Parameter</span><span>What to record</span>
                                    </div>
                                    {RAMEEZ_FIELDS.map(f => (
                                      <div className="rz-row" key={f.key}>
                                        <span className="rz-param">{f.label}</span>
                                        {f.type === 'choice' ? (
                                          <span className="rz-choices">
                                            {(() => {
                                              const v = String(val(f.key) ?? '');
                                              // anything saved that isn't one of the presets was typed by hand,
                                              // so the box reopens on it without needing a flag
                                              const isCustom = f.custom && (rameezCustom[f.key] || (v !== '' && !f.choices.includes(v)));
                                              return (
                                                <>
                                                  {f.choices.map(c => (
                                                    <button
                                                      key={c}
                                                      className={`rz-choice${!isCustom && v === c ? ' rz-choice-on' : ''}`}
                                                      onClick={() => {
                                                        if (f.custom) setRameezCustom(s2 => ({ ...s2, [f.key]: false }));
                                                        setVal(f.key, v === c && !isCustom ? '' : c);
                                                      }}
                                                    >{c}</button>
                                                  ))}
                                                  {f.custom && (
                                                    <button
                                                      className={`rz-choice${isCustom ? ' rz-choice-on' : ''}`}
                                                      onClick={() => {
                                                        setRameezCustom(s2 => ({ ...s2, [f.key]: !isCustom }));
                                                        // clear either way, so an empty box never hides a stored preset
                                                        if (isCustom || f.choices.includes(v)) setVal(f.key, '');
                                                      }}
                                                    >Custom</button>
                                                  )}
                                                  {isCustom && (
                                                    <input
                                                      className="rz-input rz-choice-box"
                                                      type="text"
                                                      placeholder="type it in"
                                                      value={f.choices.includes(v) ? '' : v}
                                                      onChange={e => setVal(f.key, e.target.value)}
                                                    />
                                                  )}
                                                </>
                                              );
                                            })()}
                                          </span>
                                        ) : (
                                          <span className="rz-fieldcell">
                                            <input
                                              className="rz-input"
                                              type={f.type === 'number' ? 'number' : f.type === 'time' ? 'time' : 'text'}
                                              min={f.min ?? (f.type === 'number' ? 0 : undefined)}
                                              max={f.max}
                                              step={f.step}
                                              placeholder={f.record}
                                              value={val(f.key)}
                                              onChange={e => setVal(f.key, e.target.value)}
                                              onBlur={e => { if (e.target.value !== '') setVal(f.key, e.target.value); }}
                                            />
                                            {f.preset && (
                                              <button
                                                type="button"
                                                className={`rz-preset${val(f.key) === f.preset.value ? ' rz-preset-on' : ''}`}
                                                title={f.preset.value}
                                                onClick={() => setVal(f.key, val(f.key) === f.preset.value ? '' : f.preset.value)}
                                              >{f.preset.label}</button>
                                            )}
                                          </span>
                                        )}
                                      </div>
                                    ))}
                                  </div>

                                  <button
                                    className="rz-save-btn"
                                    disabled={!rameezDraft}
                                    onClick={() => handleSaveRameezDay(editDate, rameezDraft)}
                                  >
                                    {r.log?.[editDate] ? `Update ${editDate}` : `Save ${editDate}`}
                                  </button>

                                  {/* previous entries */}
                                  {pastDays.length > 0 && (
                                    <div className="rz-history">
                                      <button className="rz-hist-toggle" onClick={() => setShowRameezHistory(h => !h)}>
                                        Previous entries · {logged} of {pastDays.length} days logged
                                        <span className="log-section-chevron">{showRameezHistory ? '▲' : '▼'}</span>
                                      </button>
                                      {showRameezHistory && (
                                        <div className="rz-hist-list">
                                          {pastDays.map(({ date, dayNo: n, entry }) => (
                                            <button
                                              key={date}
                                              className={`rz-hist-row${date === editDate ? ' rz-hist-on' : ''}${entry ? '' : ' rz-hist-empty'}`}
                                              onClick={() => setRameezViewDate(date)}
                                            >
                                              <span className="rz-hist-day">{n ? `Day ${n}` : 'pre'}</span>
                                              <span className="rz-hist-date">{date}</span>
                                              <span className="rz-hist-sum">
                                                {entry
                                                  ? [
                                                      entry.weight ? `${entry.weight}kg` : null,
                                                      entry.steps ? `${Number(entry.steps).toLocaleString()} steps` : null,
                                                      entry.sleepHours ? `${entry.sleepHours}h sleep` : null,
                                                    ].filter(Boolean).join(' · ') || 'logged'
                                                  : 'not logged'}
                                              </span>
                                            </button>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  )}

                              {/* the way back out, so Resume is not a one-way door */}
                              <button className="rz-stop" onClick={handleDiscontinueRameez}>
                                Discontinue this challenge
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    <div className="obj-category-label" style={{ marginTop: 10 }}>Short Term Challenges</div>

                    {/* Wife Challenge — August 2026 only */}
                    {todayString().startsWith('2026-08') && <div className="gba-section">
                      <button className="wc-toggle-btn" onClick={() => setShowWifeChallengePanel(p => !p)}>
                        🏅 Vishnupriya's Challenge
                        {(() => {
                          const today = todayString();
                          const month = today.slice(0, 7);
                          const mo = parseInt(month.slice(5, 7));
                          const yr = parseInt(month.slice(0, 4));
                          const daysInMo = new Date(yr, mo, 0).getDate();
                          const lastDay = `${month}-${String(daysInMo).padStart(2, '0')}`;
                          const complete = today > lastDay;
                          const logs = appState.wifeChallenge?.logs || {};
                          if (complete) {
                            // compute winner
                            const days2 = [];
                            for (let d = 1; d <= daysInMo; d++) days2.push(`${month}-${String(d).padStart(2, '0')}`);
                            const chandanMap2 = {};
                            (appState.stepHistory || []).forEach(e => { if (e.date.startsWith(month)) chandanMap2[e.date] = e.steps; });
                            const ct = days2.reduce((s, d) => s + (chandanMap2[d] || 0), 0);
                            const vt = days2.reduce((s, d) => s + (logs[d] !== undefined ? logs[d] + 3000 : 0), 0);
                            if (ct > vt) return <span className="obj-updated-badge">You won!</span>;
                            if (vt > ct) return <span className="obj-pending-badge">V won 💸</span>;
                            return <span className="obj-active-badge">Draw</span>;
                          }
                          return logs[today] !== undefined
                            ? <span className="obj-updated-badge">Updated</span>
                            : <span className="obj-pending-badge">Pending</span>;
                        })()}
                      </button>
                      {showWifeChallengePanel && (() => {
                        const today = todayString();
                        const month = today.slice(0, 7);
                        const year = parseInt(month.slice(0, 4));
                        const mo = parseInt(month.slice(5, 7));
                        const daysInMonth = new Date(year, mo, 0).getDate();
                        const days = [];
                        for (let d = 1; d <= daysInMonth; d++) {
                          const ds = `${month}-${String(d).padStart(2, '0')}`;
                          if (ds > today) break;
                          days.push(ds);
                        }
                        const logs = appState.wifeChallenge?.logs || {};
                        const chandanMap = {};
                        (appState.stepHistory || []).forEach(e => { if (e.date.startsWith(month)) chandanMap[e.date] = e.steps; });
                        chandanMap[today] = appState.todaySteps || 0;
                        const HEADSTART = 3000;
                        const chandanTotal = days.reduce((s, d) => s + (chandanMap[d] || 0), 0);
                        // Vishnupriya gets 3k headstart per logged day
                        const vishLoggedDays = days.filter(d => logs[d] !== undefined).length;
                        const vishTotal = days.reduce((s, d) => s + (logs[d] !== undefined ? (logs[d] + HEADSTART) : 0), 0);
                        const chandanDays10k = days.filter(d => (chandanMap[d] || 0) >= 10000).length;
                        const vishDays10k = days.filter(d => logs[d] !== undefined && (logs[d] + HEADSTART) >= 10000).length;
                        const leader = chandanTotal > vishTotal ? 'Chandan' : vishTotal > chandanTotal ? 'Vishnupriya' : null;
                        const lead = Math.abs(chandanTotal - vishTotal);
                        const monthLabel = new Date(month + '-02').toLocaleString('default', { month: 'long', year: 'numeric' });
                        const lastDayStr = `${month}-${String(daysInMonth).padStart(2, '0')}`;
                        const monthComplete = today > lastDayStr;
                        const claimed = (appState.wifeChallenge?.claimedMonths || []).includes(month);
                        const defeated = (appState.wifeChallenge?.defeatedMonths || []).includes(month);
                        return (
                          <div className="wc-panel">
                            <div className="wc-month-label">{monthLabel}</div>
                            <div className="wc-stakes">
                              <div className="wc-stake wc-stake-win">🥚 You win → 3 Starter Eggs</div>
                              <div className="wc-stake wc-stake-lose">💸 She wins → Buy her a gift</div>
                            </div>
                            <div className="wc-scoreboard">
                              <div className="wc-player wc-player-chandan">
                                <div className="wc-player-name">Chandan</div>
                                <div className="wc-player-steps">{chandanTotal.toLocaleString()}</div>
                                <div className="wc-player-sub">{chandanDays10k}d ≥ 10k</div>
                              </div>
                              <div className="wc-vs">VS</div>
                              <div className="wc-player wc-player-vish">
                                <div className="wc-player-name">Vishnupriya</div>
                                <div className="wc-player-steps">{vishTotal.toLocaleString()}</div>
                                <div className="wc-player-sub">{vishDays10k}d ≥ 10k</div>
                              </div>
                            </div>
                            {leader ? (
                              <div className={`wc-leader-bar wc-leader-${leader === 'Chandan' ? 'chandan' : 'vish'}`}>
                                {monthComplete ? `${leader} won!` : `${leader} leads`} · {lead.toLocaleString()} steps
                              </div>
                            ) : days.length > 0 ? (
                              <div className="wc-leader-bar wc-leader-tie">{monthComplete ? 'Draw!' : 'Tied!'}</div>
                            ) : null}

                            {/* Month over: claim or result */}
                            {monthComplete && leader === 'Chandan' && !claimed && (
                              <div className="wc-victory-box">
                                <div className="wc-victory-title">🏆 You won this month!</div>
                                <div className="wc-victory-sub">Claim your reward: 3 Starter Eggs</div>
                                <button className="wc-claim-btn" onClick={() => handleClaimWifeVictory(month)} disabled={claimingVictory}>
                                  {claimingVictory ? 'Opening eggs…' : '🥚 Claim 3 Starter Eggs'}
                                </button>
                              </div>
                            )}
                            {monthComplete && leader === 'Vishnupriya' && !defeated && (
                              <div className="wc-defeat-box">
                                <div className="wc-defeat-title">💸 Vishnupriya won — time to buy her something cool!</div>
                                <button className="wc-dismiss-btn" style={{ marginTop: 8 }} onClick={() => {
                                  setAppState(prev => ({
                                    ...prev,
                                    wifeChallenge: {
                                      ...(prev.wifeChallenge || initWifeChallenge()),
                                      defeatedMonths: [...(prev.wifeChallenge?.defeatedMonths || []), month],
                                    },
                                    challengeLog: [{ date: today, type: 'wifeChallenge', tier: 'epic', outcome: `Lost ${monthLabel} — owe Vishnupriya a gift` }, ...(prev.challengeLog || [])],
                                  }));
                                }}>Noted 😔</button>
                              </div>
                            )}
                            {victoryStarters && claimed && (
                              <div className="wc-starters-reveal">
                                <div className="wc-starters-title">🎉 Your 3 Starters!</div>
                                <div className="wc-starters-row">
                                  {victoryStarters.map(p => (
                                    <div key={p.uid} className="wc-starter-card">
                                      {p.sprite && <img src={p.sprite} alt={p.name} className="wc-starter-sprite" />}
                                      <div className="wc-starter-name">{p.name}</div>
                                    </div>
                                  ))}
                                </div>
                                <button className="wc-dismiss-btn" onClick={() => setVictoryStarters(null)}>Done</button>
                              </div>
                            )}

                            {!monthComplete && <div className="wc-log-section">
                              <div className="wc-log-label">Vishnupriya's steps today</div>
                              <div className="wc-log-row">
                                <input
                                  type="number"
                                  className="wc-steps-input"
                                  placeholder="Steps"
                                  min="0"
                                  value={wifeChallengeInput}
                                  onChange={e => setWifeChallengeInput(e.target.value)}
                                  onKeyDown={e => e.key === 'Enter' && handleLogWifeSteps()}
                                />
                                <button className="wc-log-btn" onClick={handleLogWifeSteps}>Log</button>
                              </div>
                            </div>}

                            <table className="wc-table">
                              <thead>
                                <tr>
                                  <th className="wc-th">Day</th>
                                  <th className="wc-th wc-th-c">Chandan</th>
                                  <th className="wc-th wc-th-c">Vishnupriya</th>
                                  <th className="wc-th wc-th-c">W</th>
                                </tr>
                              </thead>
                              <tbody>
                                {[...days].reverse().map(ds => {
                                  const day = parseInt(ds.slice(8));
                                  const cs = chandanMap[ds] || 0;
                                  const vsRaw = logs[ds] ?? null;
                                  const vsEff = vsRaw !== null ? vsRaw + HEADSTART : null;
                                  const w = vsEff !== null ? (cs > vsEff ? 'C' : vsEff > cs ? 'V' : '=') : null;
                                  return (
                                    <tr key={ds} className="wc-row">
                                      <td className="wc-td">{day}</td>
                                      <td className={`wc-td wc-td-c${cs >= 10000 ? ' wc-10k' : ''}`}>{cs ? cs.toLocaleString() : '—'}</td>
                                      <td className={`wc-td wc-td-c${vsEff !== null && vsEff >= 10000 ? ' wc-10k' : ''}`}>{vsRaw !== null ? `${vsRaw.toLocaleString()} +3k` : '—'}</td>
                                      <td className="wc-td wc-td-c">
                                        {w === 'C' && <span className="wc-win-badge wc-win-c">C</span>}
                                        {w === 'V' && <span className="wc-win-badge wc-win-v">V</span>}
                                        {w === '=' && <span className="wc-win-badge wc-win-tie">=</span>}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        );
                      })()}
                    </div>}

                    {/* Prashast's Wedding Challenge */}
                    {!(appState.weddingChallenge?.claimedReward || appState.weddingChallenge?.penaltyApplied) && <div className="gba-section">
                      <button className="wc-toggle-btn" onClick={() => setShowWeddingPanel(p => !p)}>
                        💍 Prashast's Wedding
                        {(() => {
                          const wc = appState.weddingChallenge || {};
                          const today = todayString();
                          const cw = appState.weight?.lastKg ?? null;
                          if (wc.claimedReward) return <span className="obj-updated-badge">Won!</span>;
                          if (wc.penaltyApplied) return <span className="obj-pending-badge">Lost</span>;
                          if (today > WEDDING_DATE) {
                            return cw !== null && cw <= WEDDING_GOAL_KG
                              ? <span className="obj-updated-badge">Claim!</span>
                              : <span className="obj-pending-badge">Penalty Due</span>;
                          }
                          return cw !== null && cw <= WEDDING_GOAL_KG
                            ? <span className="obj-updated-badge">Goal Reached!</span>
                            : <span className="obj-active-badge">Active</span>;
                        })()}
                      </button>
                      {showWeddingPanel && (() => {
                        const today = todayString();
                        const wc = appState.weddingChallenge || initWeddingChallenge();
                        const currentWeight = appState.weight?.lastKg ?? null;
                        const startDate = wc.startDate || today;
                        const startWeight = wc.startWeight || currentWeight || WEDDING_GOAL_KG + 5;
                        const totalDays = Math.max(1, daysBetween(startDate, WEDDING_DATE));
                        const daysElapsed = Math.max(0, daysBetween(startDate, today));
                        const daysLeft = Math.max(0, daysBetween(today, WEDDING_DATE) + 1);
                        const timePct = Math.min(100, (daysElapsed / totalDays) * 100);
                        const weightToLose = Math.max(0, startWeight - WEDDING_GOAL_KG);
                        const weightLost = currentWeight !== null ? Math.max(0, startWeight - currentWeight) : 0;
                        const weightPct = weightToLose > 0 ? Math.min(100, (weightLost / weightToLose) * 100) : 0;
                        const postWedding = today > WEDDING_DATE;
                        const goalReached = currentWeight !== null && currentWeight <= WEDDING_GOAL_KG;

                        const motivations = [
                          "You are dancing at your closest friend's wedding. YOU WANT TO LOOK HOT.",
                          "Prashast deserves to see you at your absolute best. Make it happen.",
                          "Every step today is a step closer to that dance floor. MAKE IT COUNT.",
                          "The wedding photos are forever. You will thank yourself on Jan 18th.",
                          "Champion mindset — one meal, one walk, one day at a time.",
                          "Picture yourself on that dance floor. Fit. Confident. Unstoppable.",
                        ];
                        const motivation = motivations[Math.floor((daysElapsed / totalDays) * motivations.length) % motivations.length];

                        if (wc.claimedReward) {
                          return (
                            <div className="fast-panel fast-done">
                              <div className="fast-result-title">🎊 Challenge Won!</div>
                              <div className="fast-result-sub">You looked incredible at Prashast's wedding.</div>
                            </div>
                          );
                        }
                        if (wc.penaltyApplied) {
                          return (
                            <div className="fast-panel fast-failed">
                              <div className="fast-result-title">💔 Challenge Over</div>
                              <div className="fast-result-sub">5 epic Pokémon forfeited. Next time, champion.</div>
                            </div>
                          );
                        }
                        return (
                          <div style={{ padding: '4px 0' }}>
                            <div style={{ fontSize: 9, fontStyle: 'italic', color: '#6d28d9', marginBottom: 8, lineHeight: 1.4, textAlign: 'center', fontWeight: 700, padding: '6px 8px', background: 'rgba(109,40,217,0.08)', borderRadius: 6 }}>
                              "{motivation}"
                            </div>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>88 kg</div>
                                <div style={{ fontSize: 8, color: '#b45309' }}>by Jan 18, 2027</div>
                              </div>
                              <div style={{ flex: 1, background: goalReached ? '#dcfce7' : '#fef2f2', borderRadius: 6, padding: '6px 8px', border: `1px solid ${goalReached ? '#86efac' : '#fca5a5'}` }}>
                                <div style={{ fontSize: 8, color: '#374151', fontWeight: 700 }}>CURRENT</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: goalReached ? '#15803d' : '#dc2626' }}>
                                  {currentWeight !== null ? `${currentWeight} kg` : 'Not logged'}
                                </div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>
                                  {currentWeight !== null
                                    ? (currentWeight > WEDDING_GOAL_KG ? `${(currentWeight - WEDDING_GOAL_KG).toFixed(0)} kg to go` : '✓ Goal reached!')
                                    : 'Log weight first'}
                                </div>
                              </div>
                            </div>

                            <div style={{ marginBottom: 6 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, color: '#374151', marginBottom: 3 }}>
                                <span>⏳ Time elapsed</span>
                                <span>{daysLeft}d left · {Math.round(timePct)}%</span>
                              </div>
                              <div className="loan-bar loan-bar-muted">
                                <div className="loan-bar-fill" style={{ width: `${timePct}%`, background: timePct > 80 ? '#dc2626' : timePct > 60 ? '#f59e0b' : '#0ea5e9' }} />
                              </div>
                            </div>

                            {currentWeight !== null && weightToLose > 0 && (
                              <div style={{ marginBottom: 8 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, color: '#374151', marginBottom: 3 }}>
                                  <span>⚖️ Weight progress</span>
                                  <span>{Math.round(weightPct)}% · {weightLost.toFixed(1)} kg lost</span>
                                </div>
                                <div className="loan-bar loan-bar-muted">
                                  <div className="loan-bar-fill" style={{ width: `${weightPct}%`, background: '#16a34a' }} />
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, color: '#9ca3af', marginTop: 2 }}>
                                  <span>{startWeight} kg</span>
                                  <span>{WEDDING_GOAL_KG} kg</span>
                                </div>
                              </div>
                            )}

                            <div style={{ display: 'flex', gap: 6, marginBottom: 8, fontSize: 8, padding: '6px 8px', background: '#f8fafc', borderRadius: 6, border: '1px solid #e2e8f0' }}>
                              <div style={{ flex: 1 }}>
                                <div style={{ color: '#15803d', fontWeight: 700 }}>🏆 WIN</div>
                                <div style={{ color: '#374151' }}>20 Epic Pokémon</div>
                              </div>
                              <div style={{ flex: 1 }}>
                                <div style={{ color: '#dc2626', fontWeight: 700 }}>💀 LOSE</div>
                                <div style={{ color: '#374151' }}>Lose 5 Epic Pokémon</div>
                              </div>
                            </div>

                            {goalReached && !postWedding && (
                              <button
                                style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimWeddingReward}
                                disabled={claimingWeddingReward}
                              >
                                {claimingWeddingReward ? 'Claiming…' : '🏆 Claim Your 2 Legendaries Early!'}
                              </button>
                            )}
                            {postWedding && goalReached && (
                              <button
                                style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimWeddingReward}
                                disabled={claimingWeddingReward}
                              >
                                {claimingWeddingReward ? 'Claiming…' : '🏆 You won! Claim 20 Epic'}
                              </button>
                            )}
                            {postWedding && !goalReached && (
                              <button
                                style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleApplyWeddingPenalty}
                              >
                                💀 Apply Penalty (lose 5 epics)
                              </button>
                            )}

                            <div style={{ marginTop: 6 }}>
                              {weddingImage ? (
                                <div style={{ textAlign: 'center' }}>
                                  <img src={weddingImage} alt="Motivation" style={{ width: '100%', borderRadius: 8, border: '2px solid #7c3aed' }} />
                                  <div style={{ fontSize: 8, color: '#7c3aed', marginTop: 4 }}>Your motivation · resets on refresh</div>
                                </div>
                              ) : (
                                <button
                                  style={{ width: '100%', padding: '8px', background: 'linear-gradient(135deg, #7c3aed, #db2777)', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: generatingWeddingImage ? 'default' : 'pointer', opacity: generatingWeddingImage ? 0.7 : 1 }}
                                  onClick={handleGenerateWeddingImage}
                                  disabled={generatingWeddingImage}
                                >
                                  {generatingWeddingImage ? '✨ Generating motivation…' : '🎨 Generate AI Motivation Image'}
                                </button>
                              )}
                            </div>

                            {currentWeight === null && (
                              <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginTop: 8 }}>
                                Log your weight under Weight Loss to track progress
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>}

                    {/* Rakshit & Neha Challenge */}
                    {!(appState.prudhviChallenge?.claimedReward || appState.prudhviChallenge?.penaltyApplied) && <div className="gba-section">
                      <button className="wc-toggle-btn" onClick={() => setShowPrudhviPanel(p => !p)}>
                        💍 Prudhvi's Engagement
                        {(() => {
                          const pc = appState.prudhviChallenge || {};
                          const today = todayString();
                          const cw = appState.weight?.lastKg ?? null;
                          if (today > PRUDHVI_DATE) {
                            return cw !== null && cw < PRUDHVI_GOAL_KG
                              ? <span className="obj-updated-badge">Claim!</span>
                              : <span className="obj-pending-badge">Penalty Due</span>;
                          }
                          return cw !== null && cw < PRUDHVI_GOAL_KG
                            ? <span className="obj-updated-badge">Goal Reached!</span>
                            : <span className="obj-active-badge">Active</span>;
                        })()}
                      </button>
                      {showPrudhviPanel && (() => {
                        const today = todayString();
                        const currentWeight = appState.weight?.lastKg ?? null;
                        const daysLeft = Math.max(0, daysBetween(today, PRUDHVI_DATE) + 1);
                        const postDeadline = today > PRUDHVI_DATE;
                        const goalReached = currentWeight !== null && currentWeight < PRUDHVI_GOAL_KG;
                        return (
                          <div style={{ padding: '4px 0' }}>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>below 97 kg</div>
                                <div style={{ fontSize: 8, color: '#b45309' }}>by Sep 5, 2026</div>
                              </div>
                              <div style={{ flex: 1, background: goalReached ? '#dcfce7' : '#fef2f2', borderRadius: 6, padding: '6px 8px', border: `1px solid ${goalReached ? '#86efac' : '#fca5a5'}` }}>
                                <div style={{ fontSize: 8, color: '#374151', fontWeight: 700 }}>CURRENT</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: goalReached ? '#15803d' : '#dc2626' }}>
                                  {currentWeight !== null ? `${currentWeight} kg` : 'Not logged'}
                                </div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>
                                  {currentWeight !== null ? (goalReached ? '✓ Goal hit!' : `${(currentWeight - PRUDHVI_GOAL_KG + 0.1).toFixed(1)} kg to go`) : 'Log under Weight Loss'}
                                </div>
                              </div>
                              <div style={{ flex: 1, background: '#f0f9ff', borderRadius: 6, padding: '6px 8px', border: '1px solid #bae6fd' }}>
                                <div style={{ fontSize: 8, color: '#0369a1', fontWeight: 700 }}>DEADLINE</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: postDeadline ? '#dc2626' : '#0369a1' }}>{postDeadline ? 'PASSED' : `${daysLeft}d`}</div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>Sep 5, 2026</div>
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>5 Rare Pokémon + 30k Buddy Steps</div>
                              </div>
                              <div style={{ flex: 1, background: '#fef2f2', borderRadius: 6, padding: '6px 8px', border: '1px solid #fca5a5' }}>
                                <div style={{ fontSize: 8, color: '#dc2626', fontWeight: 700 }}>💀 LOSE</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>5 Random Common Pokémon released</div>
                              </div>
                            </div>
                            {goalReached && !postDeadline && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimPrudhviReward}>
                                🏆 Claim Early — 5 Rares + 30k Steps!
                              </button>
                            )}
                            {postDeadline && goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimPrudhviReward}>
                                🏆 You won! Claim 5 Rares + 30k Steps
                              </button>
                            )}
                            {postDeadline && !goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleApplyPrudhviPenalty}>
                                💀 Apply Penalty (release 5 commons)
                              </button>
                            )}
                            {currentWeight === null && (
                              <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginTop: 8 }}>
                                Log your weight under Weight Loss to track progress
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>}

                    {Object.entries(DAY_CHALLENGES).map(([key, cfg]) => (
                      <DayChallengeCard
                        key={key}
                        cfg={cfg}
                        state={appState[key]}
                        open={openDayChallenge === key}
                        onToggle={() => setOpenDayChallenge(o => (o === key ? null : key))}
                        onLog={() => handleLogDayChallenge(key)}
                        onUndo={() => handleUndoDayChallenge(key)}
                        onClaim={() => handleClaimDayChallenge(key)}
                      />
                    ))}

                    {Object.entries(QUOTA_CHALLENGES).map(([key, cfg]) => {
                      const c = appState[key] || initQuotaChallenge();
                      if (c.finalClaimed) return null;
                      const today = todayString();
                      // a failed challenge drops off — the loss is recorded in the log
                      if (c.failedOn) return null;
                      const endDate = quotaEndDate(key);
                      const { cleanDays, streak } = quotaStats(c);
                      const notStarted = today < cfg.start;
                      const over = today > endDate;
                      const dayNo = notStarted ? 0 : Math.min(cfg.days, daysBetween(cfg.start, today) + 1);
                      const loggedToday = c.log?.[today] !== undefined;
                      const tiers = quotaFinalTiers(key);
                      const tier = tiers.find(t => cleanDays >= t.days);
                      const nextTier = [...tiers].reverse().find(t => cleanDays < t.days);
                      const toBlock = QUOTA_STREAK_BLOCK - (streak % QUOTA_STREAK_BLOCK);
                      const blockReward = grantLabel(quotaStreakGrant(key), cfg.rewardKind === 'packs' ? 'packs' : '');
                      const open = openQuotaPanel === key;
                      const draft = quotaInput[key] ?? '';
                      const unit = cfg.unit ? ` ${cfg.unit}` : '';
                      return (
                        <div className="gba-section" key={key}>
                          <button className="wc-toggle-btn" onClick={() => setOpenQuotaPanel(o => (o === key ? null : key))}>
                            {cfg.icon} {cfg.title}
                            {notStarted ? <span className="obj-active-badge">Starts {cfg.start}</span>
                              : over ? (tier ? <span className="obj-updated-badge">Claim!</span> : <span className="obj-pending-badge">Ended</span>)
                              : loggedToday ? <span className="obj-updated-badge">Logged · {streak}d</span>
                              : <span className="obj-pending-badge">Log Today</span>}
                          </button>
                          {open && (
                            <div style={{ padding: '4px 0' }}>
                              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                                <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                  <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>DAY</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>{dayNo} / {cfg.days}</div>
                                  <div style={{ fontSize: 8, color: '#b45309' }}>ends {endDate}</div>
                                </div>
                                <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                  <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>CLEAN DAYS</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#15803d' }}>{cleanDays}</div>
                                  <div style={{ fontSize: 8, color: '#6b7280' }}>{nextTier ? `${nextTier.days - cleanDays} to ${nextTier.days}` : 'top tier'}</div>
                                </div>
                                <div style={{ flex: 1, background: '#f0f9ff', borderRadius: 6, padding: '6px 8px', border: '1px solid #bae6fd' }}>
                                  <div style={{ fontSize: 8, color: '#0369a1', fontWeight: 700 }}>STREAK</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#0369a1' }}>{streak}</div>
                                  <div style={{ fontSize: 8, color: '#6b7280' }}>{streak > 0 ? `${toBlock} to ${blockReward}` : `${QUOTA_STREAK_BLOCK} for ${blockReward}`}</div>
                                </div>
                              </div>

                              {!notStarted && !over && (() => {
                                const logged = Object.keys(c.log || {}).sort();
                                const last = logged.length ? logged[logged.length - 1] : cfg.start;
                                const idleLeft = Math.max(0, IDLE_FAIL_DAYS - daysBetween(last, today));
                                return (
                                  <div className={`dcf-rule${idleLeft <= 3 ? ' dcf-rule-warn' : ''}`}>
                                    <span className="dcf-rule-k">Keep it alive</span>
                                    <span className="dcf-rule-t">
                                      Log at least once a week. {idleLeft === 0
                                        ? <b>Log today or this fails</b>
                                        : <>{idleLeft} day{idleLeft === 1 ? '' : 's'} of silence left</>} — failing costs {IDLE_FAIL_PENALTY} random commons.
                                    </span>
                                  </div>
                                );
                              })()}

                              {!notStarted && !over && (
                                <div className="sw-log-row">
                                  <span className="sw-log-label">{cfg.inputLabel}</span>
                                  <input
                                    className="sw-log-input"
                                    type="number"
                                    min="0"
                                    step={cfg.step}
                                    placeholder={String(c.log?.[today] ?? 0)}
                                    value={draft}
                                    onChange={e => setQuotaInput(q => ({ ...q, [key]: e.target.value }))}
                                  />
                                  <button className="sw-log-zero" onClick={() => handleLogQuota(key, today, 0)}>Clean day ✓</button>
                                  <button className="sw-log-save" disabled={draft === ''} onClick={() => handleLogQuota(key, today, draft)}>Log</button>
                                </div>
                              )}
                              {loggedToday && (
                                <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginBottom: 6 }}>
                                  Today logged as {c.log[today]}{unit} — logging again overwrites it
                                </div>
                              )}

                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 6 }}>
                                {tiers.map(t => (
                                  <div key={t.days} style={{
                                    display: 'flex', gap: 6, fontSize: 8, padding: '3px 6px', borderRadius: 4,
                                    background: tier?.days === t.days ? '#14532d' : 'transparent',
                                    border: tier?.days === t.days ? '1px solid #22c55e' : '1px solid transparent',
                                    opacity: cleanDays >= t.days && tier?.days !== t.days ? 0.35 : 1,
                                  }}>
                                    <span style={{ minWidth: 54, fontWeight: 700, color: tier?.days === t.days ? '#22c55e' : '#9ca3af' }}>{t.days}/{cfg.days} days</span>
                                    <span style={{ flex: 1, color: tier?.days === t.days ? '#86efac' : '#6b7280' }}>{t.label}</span>
                                  </div>
                                ))}
                              </div>

                              <div style={{ background: '#fef2f2', border: '1px solid #fca5a5', borderRadius: 6, padding: '5px 7px', marginBottom: 6 }}>
                                <div style={{ fontSize: 8, color: '#dc2626', fontWeight: 700, marginBottom: 2 }}>
                                  QUOTA — {cfg.quotaLabel}
                                </div>
                                {QUOTA_PENALTIES.map(p => (
                                  <div key={p.windowDays} style={{ fontSize: 8, color: '#374151' }}>
                                    {p.label} → lose {p.lose} common
                                  </div>
                                ))}
                                <div style={{ fontSize: 8, color: '#374151' }}>
                                  {QUOTA_PENALTY_BASE.label} → lose {QUOTA_PENALTY_BASE.lose} common
                                </div>
                                <div style={{ fontSize: 7, color: '#9ca3af', marginTop: 2 }}>
                                  Closest rule wins — slipping again soon costs more. A quota day still breaks your streak.
                                </div>
                              </div>

                              {over && tier && (
                                <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer' }}
                                  onClick={() => handleClaimQuotaFinal(key)}>
                                  🏆 {cleanDays} clean days — claim {tier.label}
                                </button>
                              )}
                              {over && !tier && (
                                <div style={{ fontSize: 9, color: '#dc2626', textAlign: 'center', fontWeight: 700 }}>
                                  Ended with {cleanDays} clean days — under the {tiers.at(-1).days}-day tier
                                </div>
                              )}
                              <div style={{ fontSize: 7, color: '#6b7280', textAlign: 'center', marginTop: 4 }}>
                                {cfg.note}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {!appState.weightGoal?.claimedReward && (() => {
                      const today = todayString();
                      const g = weightGoalState(appState, today);
                      const daysLeft = Math.max(0, daysBetween(today, WEIGHT_GOAL_BY));
                      const buddyPoke = appState.buddy ? appState.pokemon.find(p => p.uid === appState.buddy) : null;
                      // nothing is lost by missing it, so once the date passes it
                      // simply stops rather than charging anything
                      if (g.over && !g.won) return null;
                      return (
                        <div className="gba-section">
                          <button className="wc-toggle-btn" onClick={() => setShowWeightGoalPanel(p => !p)}>
                            ⚖️ Reach {WEIGHT_GOAL_KG}kg
                            {g.won
                              ? <span className="obj-updated-badge">Claim!</span>
                              : <span className="obj-active-badge">{g.toGo !== null ? `${g.toGo.toFixed(1)}kg to go` : 'No weigh-in yet'}</span>}
                          </button>
                          {showWeightGoalPanel && (
                            <div className="wg-goal">
                              <div className="wg-goal-boxes">
                                <div className="wg-goal-box">
                                  <span className="wg-goal-k">Target</span>
                                  <span className="wg-goal-v">{WEIGHT_GOAL_KG}<i>kg</i></span>
                                  <span className="wg-goal-s">by {fmtDMY(WEIGHT_GOAL_BY)}</span>
                                </div>
                                <div className="wg-goal-box">
                                  <span className="wg-goal-k">Now</span>
                                  <span className="wg-goal-v">{g.latest ? g.latest.kg.toFixed(1) : '—'}<i>kg</i></span>
                                  <span className="wg-goal-s">{g.latest ? fmtDMY(g.latest.date) : 'nothing logged'}</span>
                                </div>
                                <div className="wg-goal-box">
                                  <span className="wg-goal-k">{g.won ? 'Done' : 'To go'}</span>
                                  <span className={`wg-goal-v${g.won ? ' wg-goal-win' : ''}`}>
                                    {g.won ? '✓' : g.toGo !== null ? g.toGo.toFixed(1) : '—'}{!g.won && g.toGo !== null && <i>kg</i>}
                                  </span>
                                  <span className="wg-goal-s">{g.won ? `hit ${fmtDMY(g.best.date)}` : `${daysLeft} days left`}</span>
                                </div>
                              </div>

                              <div className="wg-goal-reward">
                                <span className="wg-goal-k">Reward</span>
                                <span className="mb-chips">
                                  <span className="mb-chip mb-chip-common">20 common</span>
                                  <span className="mb-chip mb-chip-rare">10 rare</span>
                                  <span className="mb-chip mb-chip-epic">5 epic</span>
                                  <span className="mb-chip mb-chip-evo">{fmtNum(WEIGHT_GOAL_BUDDY_STEPS)} buddy steps</span>
                                  <span className="mb-chip mb-chip-evo" title={FREE_EVO_WHERE}>{freeEvoLabel(WEIGHT_GOAL_FREE_EVOS)}</span>
                                </span>
                                <span className="rw-where">{FREE_EVO_WHERE}</span>
                              </div>

                              <div className="wg-goal-note">No penalty — missing it costs nothing.</div>

                              {g.won && !buddyPoke && (
                                <div className="dcf-rule dcf-rule-warn">
                                  <span className="dcf-rule-k">Heads up</span>
                                  <span className="dcf-rule-t">
                                    No buddy set, so the {fmtNum(WEIGHT_GOAL_BUDDY_STEPS)} steps would go nowhere. Pick one first.
                                  </span>
                                </div>
                              )}

                              {g.won && (
                                <button className="fast-claim-btn" onClick={handleClaimWeightGoal}>
                                  🏆 {g.best.kg.toFixed(1)}kg reached — claim
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {!(appState.decChallenge?.claimedReward || appState.decChallenge?.penaltyApplied) && (() => {
                      const today = todayString();
                      const notStarted = today.slice(0, 7) < DEC_MONTH;
                      const monthOver = today.slice(0, 7) > DEC_MONTH;
                      const inMonth = today.slice(0, 7) === DEC_MONTH;
                      const dim = 31;
                      const dayOfMonth = inMonth ? Number(today.slice(8, 10)) : (monthOver ? dim : 0);
                      const daysLeft = notStarted ? dim : Math.max(0, dim - dayOfMonth) + (inMonth ? 1 : 0);

                      // a day counts toward every tier it clears
                      const prog = DEC_TIERS.map(t => {
                        const hit = daysMeetingGoal(appState.stepHistory, DEC_MONTH, t.goal, today, appState.todaySteps);
                        return { ...t, hit, done: hit >= t.need, short: Math.max(0, t.need - hit) };
                      });
                      const won = prog.every(t => t.done);
                      // the hardest unmet tier decides whether it is still reachable
                      const impossible = !won && prog.some(t => t.short > daysLeft);
                      const totalNeed = prog.reduce((s, t) => s + t.need, 0);
                      const totalHit = prog.reduce((s, t) => s + Math.min(t.hit, t.need), 0);

                      return (
                        <div className="gba-section">
                          <button className="wc-toggle-btn" onClick={() => setShowDecPanel(p => !p)}>
                            🎄 December Step Spread
                            {notStarted ? <span className="obj-active-badge">Starts Dec 1</span>
                              : won ? <span className="obj-updated-badge">{monthOver ? 'Claim!' : 'All tiers hit!'}</span>
                              : impossible ? <span className="obj-pending-badge">Penalty Due</span>
                              : <span className="obj-active-badge">{totalHit}/{totalNeed}</span>}
                          </button>
                          {showDecPanel && (
                            <div style={{ padding: '4px 0' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginBottom: 8 }}>
                                {prog.map(t => {
                                  const pct = Math.min(100, (t.hit / t.need) * 100);
                                  return (
                                    <div key={t.goal} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                      <span style={{ minWidth: 30, fontSize: 9, fontWeight: 800, color: t.done ? '#15803d' : '#374151' }}>{t.label}</span>
                                      <div style={{ flex: 1, height: 7, background: '#e5e7eb', borderRadius: 4, overflow: 'hidden' }}>
                                        <div style={{ width: `${pct}%`, height: '100%', borderRadius: 4, background: t.done ? '#16a34a' : '#f59e0b', transition: 'width .3s ease' }} />
                                      </div>
                                      <span style={{ minWidth: 40, textAlign: 'right', fontSize: 9, fontWeight: 700, color: t.done ? '#15803d' : '#6b7280' }}>
                                        {Math.min(t.hit, t.need)}/{t.need}
                                      </span>
                                      <span style={{ width: 12, fontSize: 9, color: '#16a34a' }}>{t.done ? '✓' : ''}</span>
                                    </div>
                                  );
                                })}
                              </div>
                              <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginBottom: 8 }}>
                                A day counts toward every tier it clears · {notStarted ? dim : daysLeft} days left
                              </div>

                              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                                <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                  <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
                                  <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>10 rare Pokémon</div>
                                </div>
                                <div style={{ flex: 1, background: '#fef2f2', borderRadius: 6, padding: '6px 8px', border: '1px solid #fca5a5' }}>
                                  <div style={{ fontSize: 8, color: '#dc2626', fontWeight: 700 }}>💀 LOSE</div>
                                  <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>3 epic released · buddy frozen 1 week</div>
                                </div>
                              </div>

                              <div style={{ display: 'flex', gap: 2, justifyContent: 'space-between', marginBottom: 8 }}>
                                {DEC_REWARD_DEX.map(id => (
                                  <img key={id} src={pokemonSpriteUrl(id)} alt="" loading="lazy"
                                    style={{ width: '100%', maxWidth: 30, height: 'auto', filter: won ? 'none' : 'brightness(0)', opacity: won ? 1 : 0.2 }} />
                                ))}
                              </div>

                              {won && (
                                <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer' }}
                                  onClick={handleClaimDecReward}>
                                  🏆 {monthOver ? 'You won! Claim 10 rares' : 'Claim Early — 10 rares!'}
                                </button>
                              )}
                              {impossible && (
                                <button style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer' }}
                                  onClick={handleApplyDecPenalty}>
                                  💀 Apply Penalty (3 epic + buddy frozen)
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {!(appState.runChallenge?.claimedReward || appState.runChallenge?.penaltyApplied) && (() => {
                      const today = todayString();
                      const c = appState.runChallenge || initRunChallenge();
                      const runs = (c.log || []).length;
                      const notStarted = today < RUN_START;
                      const windowOver = today > RUN_END;
                      const inWindow = !notStarted && !windowOver;
                      const loggedToday = (c.log || []).includes(today);
                      const won = runs >= RUN_NEED;
                      // today still counts as a chance unless it is already logged
                      const daysLeft = notStarted ? daysBetween(RUN_START, RUN_END) + 1
                        : inWindow ? daysBetween(today, RUN_END) + (loggedToday ? 0 : 1)
                        : 0;
                      const impossible = !won && (RUN_NEED - runs) > daysLeft;
                      const pct = Math.min(100, (runs / RUN_NEED) * 100);
                      const buddyPoke = appState.buddy ? appState.pokemon.find(p => p.uid === appState.buddy) : null;

                      return (
                        <div className="gba-section">
                          <button className="wc-toggle-btn" onClick={() => setShowRunPanel(p => !p)}>
                            🏃 5×5K Outside
                            {won ? <span className="obj-updated-badge">{windowOver ? 'Claim!' : 'Goal Reached!'}</span>
                              : impossible ? <span className="obj-pending-badge">Penalty Due</span>
                              : notStarted ? <span className="obj-active-badge">Starts {fmtDMY(RUN_START).slice(0, 6)}</span>
                              : <span className="obj-active-badge">{runs}/{RUN_NEED}</span>}
                          </button>
                          {showRunPanel && (
                            <div style={{ padding: '4px 0' }}>
                              <div className="dcf-rule">
                                <span className="dcf-rule-k">Rules</span>
                                <span className="dcf-rule-t">
                                  <span className="dcf-rule-line">Five runs of 5K or more, outside, between {fmtDMY(RUN_START)} and {fmtDMY(RUN_END)}</span>
                                  <span className="dcf-rule-line">One counts per day — logged by hand</span>
                                </span>
                              </div>
                              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                                <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                  <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>{RUN_NEED} runs</div>
                                  <div style={{ fontSize: 8, color: '#b45309' }}>5K outside</div>
                                </div>
                                <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                  <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
                                  <div style={{ fontSize: 11, fontWeight: 900, color: '#15803d' }}>{RUN_FREE_EVOS} free evos</div>
                                  <div style={{ fontSize: 8, color: '#6b7280' }}>+ {RUN_BUDDY_STEPS.toLocaleString()} buddy steps</div>
                                </div>
                                <div style={{ flex: 1, background: '#fef2f2', borderRadius: 6, padding: '6px 8px', border: '1px solid #fecaca' }}>
                                  <div style={{ fontSize: 8, color: '#991b1b', fontWeight: 700 }}>💀 LOSE</div>
                                  <div style={{ fontSize: 11, fontWeight: 900, color: '#b91c1c' }}>Buddy wiped</div>
                                  <div style={{ fontSize: 8, color: '#6b7280' }}>
                                    {buddyPoke ? `${buddyPoke.name}: ${(buddyPoke.buddySteps || 0).toLocaleString()}` : 'no buddy set'}
                                  </div>
                                </div>
                              </div>

                              <div style={{ marginBottom: 8 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, color: '#6b7280', marginBottom: 3 }}>
                                  <span>{runs} / {RUN_NEED}</span>
                                  <span>{inWindow ? `${daysLeft} day${daysLeft === 1 ? '' : 's'} left` : notStarted ? 'not started' : 'window closed'}</span>
                                </div>
                                <div style={{ height: 7, background: '#e5e7eb', borderRadius: 4, overflow: 'hidden' }}>
                                  <div style={{ width: `${pct}%`, height: '100%', background: won ? '#16a34a' : impossible ? '#dc2626' : '#f59e0b', borderRadius: 4, transition: 'width .3s ease' }} />
                                </div>
                              </div>

                              {(c.log || []).length > 0 && (
                                <div className="dcf-rule">
                                  <span className="dcf-rule-k">Ran on</span>
                                  <span className="dcf-rule-t">{[...c.log].sort().map(d => fmtDMY(d)).join(' · ')}</span>
                                </div>
                              )}

                              {won ? (
                                <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer' }}
                                  onClick={handleClaimRunReward}>
                                  🏆 Claim {RUN_FREE_EVOS} free evolutions + {RUN_BUDDY_STEPS.toLocaleString()} buddy steps
                                </button>
                              ) : impossible ? (
                                <button style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer' }}
                                  onClick={handleApplyRunPenalty}>
                                  💀 Apply Penalty (buddy loses every banked step)
                                </button>
                              ) : (
                                <button
                                  style={{ width: '100%', padding: '8px', background: (!inWindow || loggedToday) ? '#e5e7eb' : '#16a34a', color: (!inWindow || loggedToday) ? '#6b7280' : '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: (!inWindow || loggedToday) ? 'default' : 'pointer' }}
                                  onClick={handleLogRun}
                                  disabled={!inWindow || loggedToday}
                                >
                                  {notStarted ? `Starts ${fmtDMY(RUN_START)}` : loggedToday ? '✓ Logged today' : '🏃 Log a 5K run'}
                                </button>
                              )}

                              {loggedToday && !won && (
                                <button style={{ width: '100%', padding: '5px', marginTop: 6, background: 'none', color: '#9ca3af', border: '1px solid #e5e7eb', borderRadius: 5, fontWeight: 700, fontSize: 8, cursor: 'pointer' }}
                                  onClick={handleUndoRun}>
                                  Undo today's run
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {!(appState.novChallenge?.claimedReward || appState.novChallenge?.penaltyApplied) && (() => {
                      const today = todayString();
                      const hit = daysMeetingGoal(appState.stepHistory, NOV_MONTH, NOV_STEP_GOAL, today, appState.todaySteps);
                      const monthOver = today.slice(0, 7) > NOV_MONTH;
                      const notStarted = today.slice(0, 7) < NOV_MONTH;
                      // Chances left to add a qualifying day. Today still counts as one
                      // unless it has already cleared the goal, in which case it is in `hit`
                      // — without that, the last day of the month reads as lost before it is over.
                      const inMonth = today.slice(0, 7) === NOV_MONTH;
                      const dayOfMonth = inMonth ? Number(today.slice(8, 10)) : (monthOver ? NOV_DAYS_IN_MONTH : 0);
                      const todayHit = inMonth && (appState.todaySteps || 0) >= NOV_STEP_GOAL;
                      const daysLeft = notStarted
                        ? NOV_DAYS_IN_MONTH
                        : Math.max(0, NOV_DAYS_IN_MONTH - dayOfMonth) + (inMonth && !todayHit ? 1 : 0);
                      const needed = Math.max(0, NOV_DAYS_REQUIRED - hit);
                      const won = hit >= NOV_DAYS_REQUIRED;
                      const impossible = !won && needed > daysLeft;   // can no longer be reached
                      const pct = Math.min(100, (hit / NOV_DAYS_REQUIRED) * 100);
                      return (
                        <div className="gba-section">
                          <button className="wc-toggle-btn" onClick={() => setShowNovPanel(p => !p)}>
                            📅 November 20/30
                            {won
                              ? <span className="obj-updated-badge">{monthOver ? 'Claim!' : 'Goal Reached!'}</span>
                              : impossible
                                ? <span className="obj-pending-badge">Penalty Due</span>
                                : notStarted
                                  ? <span className="obj-active-badge">Starts Nov 1</span>
                                  : <span className="obj-active-badge">{hit}/{NOV_DAYS_REQUIRED}</span>}
                          </button>
                          {showNovPanel && (
                            <div style={{ padding: '4px 0' }}>
                              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                                <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                  <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>{NOV_DAYS_REQUIRED} / {NOV_DAYS_IN_MONTH} days</div>
                                  <div style={{ fontSize: 8, color: '#b45309' }}>{fmtNum(NOV_STEP_GOAL)}+ steps each</div>
                                </div>
                                <div style={{ flex: 1, background: won ? '#dcfce7' : impossible ? '#fef2f2' : '#f0f9ff', borderRadius: 6, padding: '6px 8px', border: `1px solid ${won ? '#86efac' : impossible ? '#fca5a5' : '#bae6fd'}` }}>
                                  <div style={{ fontSize: 8, color: '#374151', fontWeight: 700 }}>DONE</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: won ? '#15803d' : impossible ? '#dc2626' : '#0369a1' }}>{hit}</div>
                                  <div style={{ fontSize: 8, color: '#6b7280' }}>
                                    {won ? '✓ Goal hit!' : impossible ? 'Out of days' : `${needed} more needed`}
                                  </div>
                                </div>
                                <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                  <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>CHANCES</div>
                                  <div style={{ fontSize: 13, fontWeight: 900, color: '#15803d' }}>{daysLeft}</div>
                                  <div style={{ fontSize: 8, color: '#6b7280' }}>days left to count</div>
                                </div>
                              </div>

                              <div style={{ marginBottom: 8 }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8, color: '#6b7280', marginBottom: 3 }}>
                                  <span>{hit} / {NOV_DAYS_REQUIRED} qualifying days</span>
                                  <span>{Math.floor(pct)}%</span>
                                </div>
                                <div style={{ height: 7, background: '#e5e7eb', borderRadius: 4, overflow: 'hidden' }}>
                                  <div style={{ width: `${pct}%`, height: '100%', background: won ? '#16a34a' : impossible ? '#dc2626' : '#f59e0b', borderRadius: 4, transition: 'width .3s ease' }} />
                                </div>
                              </div>

                              <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                                <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                  <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
                                  <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>10 Epic Pokémon</div>
                                </div>
                                <div style={{ flex: 1, background: '#fef2f2', borderRadius: 6, padding: '6px 8px', border: '1px solid #fca5a5' }}>
                                  <div style={{ fontSize: 8, color: '#dc2626', fontWeight: 700 }}>💀 LOSE</div>
                                  <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>2 Rare Pokémon released</div>
                                </div>
                              </div>

                              {won && (
                                <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                  onClick={handleClaimNovReward}>
                                  🏆 {monthOver ? 'You won! Claim 10 Epic' : 'Claim Early — 10 Epic!'}
                                </button>
                              )}
                              {impossible && (
                                <button style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                  onClick={handleApplyNovPenalty}>
                                  💀 Apply Penalty (release 2 rares)
                                </button>
                              )}
                              <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center' }}>
                                Auto-tracked from your daily steps — nothing to log
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {!(appState.singaporeTrip?.claimedReward || appState.singaporeTrip?.penaltyApplied) && <div className="gba-section">
                      <button className="wc-toggle-btn" onClick={() => setShowSingaporePanel(p => !p)}>
                        ✈️ Singapore Trip
                        {(() => {
                          const today = todayString();
                          const cw = appState.weight?.lastKg ?? null;
                          if (today > SINGAPORE_DATE) {
                            return cw !== null && cw < SINGAPORE_GOAL_KG
                              ? <span className="obj-updated-badge">Claim!</span>
                              : <span className="obj-pending-badge">Penalty Due</span>;
                          }
                          return cw !== null && cw < SINGAPORE_GOAL_KG
                            ? <span className="obj-updated-badge">Goal Reached!</span>
                            : <span className="obj-active-badge">Active</span>;
                        })()}
                      </button>
                      {showSingaporePanel && (() => {
                        const today = todayString();
                        const currentWeight = appState.weight?.lastKg ?? null;
                        const daysLeft = Math.max(0, daysBetween(today, SINGAPORE_DATE) + 1);
                        const postDeadline = today > SINGAPORE_DATE;
                        const goalReached = currentWeight !== null && currentWeight < SINGAPORE_GOAL_KG;
                        return (
                          <div style={{ padding: '4px 0' }}>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>below {SINGAPORE_GOAL_KG} kg</div>
                                <div style={{ fontSize: 8, color: '#b45309' }}>by {SINGAPORE_DATE_LABEL}</div>
                              </div>
                              <div style={{ flex: 1, background: goalReached ? '#dcfce7' : '#fef2f2', borderRadius: 6, padding: '6px 8px', border: `1px solid ${goalReached ? '#86efac' : '#fca5a5'}` }}>
                                <div style={{ fontSize: 8, color: '#374151', fontWeight: 700 }}>CURRENT</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: goalReached ? '#15803d' : '#dc2626' }}>
                                  {currentWeight !== null ? `${currentWeight} kg` : 'Not logged'}
                                </div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>
                                  {currentWeight !== null ? (goalReached ? '✓ Goal hit!' : `${(currentWeight - SINGAPORE_GOAL_KG + 0.1).toFixed(1)} kg to go`) : 'Log under Weight Loss'}
                                </div>
                              </div>
                              <div style={{ flex: 1, background: '#f0f9ff', borderRadius: 6, padding: '6px 8px', border: '1px solid #bae6fd' }}>
                                <div style={{ fontSize: 8, color: '#0369a1', fontWeight: 700 }}>DEADLINE</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: postDeadline ? '#dc2626' : '#0369a1' }}>{postDeadline ? 'PASSED' : `${daysLeft}d`}</div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>{SINGAPORE_DATE_LABEL}</div>
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>10 Epic Pokémon</div>
                              </div>
                              <div style={{ flex: 1, background: '#fef2f2', borderRadius: 6, padding: '6px 8px', border: '1px solid #fca5a5' }}>
                                <div style={{ fontSize: 8, color: '#dc2626', fontWeight: 700 }}>💀 LOSE</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>2 Rare Pokémon released</div>
                              </div>
                            </div>
                            {goalReached && !postDeadline && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimSingaporeReward}>
                                🏆 Claim Early — 10 Epic!
                              </button>
                            )}
                            {postDeadline && goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimSingaporeReward}>
                                🏆 You won! Claim 10 Epic
                              </button>
                            )}
                            {postDeadline && !goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleApplySingaporePenalty}>
                                💀 Apply Penalty (release 2 rares)
                              </button>
                            )}
                            {currentWeight === null && (
                              <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginTop: 8 }}>
                                Log your weight under Weight Loss to track progress
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>}

                    {!(appState.prudhviWeddingChallenge?.claimedReward || appState.prudhviWeddingChallenge?.penaltyApplied) && <div className="gba-section">
                      <button className="wc-toggle-btn" onClick={() => setShowPrudhviWeddingPanel(p => !p)}>
                        💒 Prudhvi's Wedding
                        {(() => {
                          const today = todayString();
                          const cw = appState.weight?.lastKg ?? null;
                          if (today > PRUDHVI_WEDDING_DATE) {
                            return cw !== null && cw < PRUDHVI_WEDDING_GOAL_KG
                              ? <span className="obj-updated-badge">Claim!</span>
                              : <span className="obj-pending-badge">Penalty Due</span>;
                          }
                          return cw !== null && cw < PRUDHVI_WEDDING_GOAL_KG
                            ? <span className="obj-updated-badge">Goal Reached!</span>
                            : <span className="obj-active-badge">Active</span>;
                        })()}
                      </button>
                      {showPrudhviWeddingPanel && (() => {
                        const today = todayString();
                        const currentWeight = appState.weight?.lastKg ?? null;
                        const daysLeft = Math.max(0, daysBetween(today, PRUDHVI_WEDDING_DATE) + 1);
                        const postDeadline = today > PRUDHVI_WEDDING_DATE;
                        const goalReached = currentWeight !== null && currentWeight < PRUDHVI_WEDDING_GOAL_KG;
                        return (
                          <div style={{ padding: '4px 0' }}>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>below 94 kg</div>
                                <div style={{ fontSize: 8, color: '#b45309' }}>by Nov 14, 2026</div>
                              </div>
                              <div style={{ flex: 1, background: goalReached ? '#dcfce7' : '#fef2f2', borderRadius: 6, padding: '6px 8px', border: `1px solid ${goalReached ? '#86efac' : '#fca5a5'}` }}>
                                <div style={{ fontSize: 8, color: '#374151', fontWeight: 700 }}>CURRENT</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: goalReached ? '#15803d' : '#dc2626' }}>
                                  {currentWeight !== null ? `${currentWeight} kg` : 'Not logged'}
                                </div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>
                                  {currentWeight !== null ? (goalReached ? '✓ Goal hit!' : `${(currentWeight - PRUDHVI_WEDDING_GOAL_KG + 0.1).toFixed(1)} kg to go`) : 'Log under Weight Loss'}
                                </div>
                              </div>
                              <div style={{ flex: 1, background: '#f0f9ff', borderRadius: 6, padding: '6px 8px', border: '1px solid #bae6fd' }}>
                                <div style={{ fontSize: 8, color: '#0369a1', fontWeight: 700 }}>DEADLINE</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: postDeadline ? '#dc2626' : '#0369a1' }}>{postDeadline ? 'PASSED' : `${daysLeft}d`}</div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>Nov 14, 2026</div>
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>10 Epic Pokémon</div>
                              </div>
                              <div style={{ flex: 1, background: '#fef2f2', borderRadius: 6, padding: '6px 8px', border: '1px solid #fca5a5' }}>
                                <div style={{ fontSize: 8, color: '#dc2626', fontWeight: 700 }}>💀 LOSE</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>2 Rare Pokémon released</div>
                              </div>
                            </div>
                            {goalReached && !postDeadline && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimPrudhviWeddingReward}>
                                🏆 Claim Early — 10 Epic!
                              </button>
                            )}
                            {postDeadline && goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimPrudhviWeddingReward}>
                                🏆 You won! Claim 10 Epic
                              </button>
                            )}
                            {postDeadline && !goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleApplyPrudhviWeddingPenalty}>
                                💀 Apply Penalty (release 2 rares)
                              </button>
                            )}
                            {currentWeight === null && (
                              <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginTop: 8 }}>
                                Log your weight under Weight Loss to track progress
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>}

                    {!(appState.rnChallenge?.claimedReward || appState.rnChallenge?.penaltyApplied) && <div className="gba-section">
                      <button className="wc-toggle-btn" onClick={() => setShowRNPanel(p => !p)}>
                        🤝 Rakshit &amp; Neha Meet
                        {(() => {
                          const rn = appState.rnChallenge || {};
                          const today = todayString();
                          const cw = appState.weight?.lastKg ?? null;
                          if (rn.claimedReward) return <span className="obj-updated-badge">Won!</span>;
                          if (rn.penaltyApplied) return <span className="obj-pending-badge">Lost</span>;
                          if (today > RN_DATE) {
                            return cw !== null && cw < RN_GOAL_KG
                              ? <span className="obj-updated-badge">Claim!</span>
                              : <span className="obj-pending-badge">Penalty Due</span>;
                          }
                          return cw !== null && cw < RN_GOAL_KG
                            ? <span className="obj-updated-badge">Goal Reached!</span>
                            : <span className="obj-active-badge">Active</span>;
                        })()}
                      </button>
                      {showRNPanel && (() => {
                        const today = todayString();
                        const rn = appState.rnChallenge || { claimedReward: false, penaltyApplied: false };
                        const currentWeight = appState.weight?.lastKg ?? null;
                        const daysLeft = Math.max(0, daysBetween(today, RN_DATE) + 1);
                        const postDeadline = today > RN_DATE;
                        const goalReached = currentWeight !== null && currentWeight < RN_GOAL_KG;

                        if (rn.claimedReward) return (
                          <div className="fast-panel fast-done">
                            <div className="fast-result-title">🎉 Challenge Won!</div>
                            <div className="fast-result-sub">Looking great at the meet — 5 Rares + 30k buddy steps claimed.</div>
                          </div>
                        );
                        if (rn.penaltyApplied) return (
                          <div className="fast-panel fast-failed">
                            <div className="fast-result-title">💔 Challenge Lost</div>
                            <div className="fast-result-sub">5 common Pokémon released. Keep grinding.</div>
                          </div>
                        );
                        return (
                          <div style={{ padding: '4px 0' }}>
                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#fef3c7', borderRadius: 6, padding: '6px 8px', border: '1px solid #fcd34d' }}>
                                <div style={{ fontSize: 8, color: '#92400e', fontWeight: 700 }}>GOAL</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: '#78350f' }}>below 98 kg</div>
                                <div style={{ fontSize: 8, color: '#b45309' }}>by Aug 29, 2026</div>
                              </div>
                              <div style={{ flex: 1, background: goalReached ? '#dcfce7' : '#fef2f2', borderRadius: 6, padding: '6px 8px', border: `1px solid ${goalReached ? '#86efac' : '#fca5a5'}` }}>
                                <div style={{ fontSize: 8, color: '#374151', fontWeight: 700 }}>CURRENT</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: goalReached ? '#15803d' : '#dc2626' }}>
                                  {currentWeight !== null ? `${currentWeight} kg` : 'Not logged'}
                                </div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>
                                  {currentWeight !== null ? (goalReached ? '✓ Goal hit!' : `${(currentWeight - RN_GOAL_KG + 0.1).toFixed(1)} kg to go`) : 'Log under Weight Loss'}
                                </div>
                              </div>
                              <div style={{ flex: 1, background: '#f0f9ff', borderRadius: 6, padding: '6px 8px', border: '1px solid #bae6fd' }}>
                                <div style={{ fontSize: 8, color: '#0369a1', fontWeight: 700 }}>DEADLINE</div>
                                <div style={{ fontSize: 13, fontWeight: 900, color: postDeadline ? '#dc2626' : '#0369a1' }}>{postDeadline ? 'PASSED' : `${daysLeft}d`}</div>
                                <div style={{ fontSize: 8, color: '#6b7280' }}>Aug 29, 2026</div>
                              </div>
                            </div>

                            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                              <div style={{ flex: 1, background: '#f0fdf4', borderRadius: 6, padding: '6px 8px', border: '1px solid #bbf7d0' }}>
                                <div style={{ fontSize: 8, color: '#166534', fontWeight: 700 }}>🏆 WIN</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>5 Rare Pokémon + 30k Buddy Steps</div>
                              </div>
                              <div style={{ flex: 1, background: '#fef2f2', borderRadius: 6, padding: '6px 8px', border: '1px solid #fca5a5' }}>
                                <div style={{ fontSize: 8, color: '#dc2626', fontWeight: 700 }}>💀 LOSE</div>
                                <div style={{ fontSize: 9, color: '#374151', fontWeight: 600 }}>5 Random Common Pokémon released</div>
                              </div>
                            </div>

                            {goalReached && !postDeadline && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimRNReward}>
                                🏆 Claim Early — 5 Rares + 30k Steps!
                              </button>
                            )}
                            {postDeadline && goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleClaimRNReward}>
                                🏆 You won! Claim 5 Rares + 30k Steps
                              </button>
                            )}
                            {postDeadline && !goalReached && (
                              <button style={{ width: '100%', padding: '8px', background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, fontWeight: 800, fontSize: 10, cursor: 'pointer', marginBottom: 6 }}
                                onClick={handleApplyRNPenalty}>
                                💀 Apply Penalty (release 5 commons)
                              </button>
                            )}
                            {currentWeight === null && (
                              <div style={{ fontSize: 8, color: '#9ca3af', textAlign: 'center', marginTop: 8 }}>
                                Log your weight under Weight Loss to track progress
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>}

                  </div>
                </div>
              )}
              {/* ── Log Panel ── */}
              {showStepsHistoryPanel && (
                <div className="pw-icon-panel">
                  <div className="pw-ip-header">
                    <span className="pw-ip-title">📋 Log</span>
                    {(appState.stepHistory || []).length > 0 && (
                      <button
                        className="sh-download-btn"
                        onClick={() => {
                          // one row per date, merged from every source that records a day
                          const byDate = new Map();
                          const at = d => {
                            if (!byDate.has(d)) byDate.set(d, { date: d });
                            return byDate.get(d);
                          };

                          (appState.stepHistory || []).forEach(e => { at(e.date).steps = e.steps; });

                          // distance only exists as text in the challenge log, e.g. "5.2km covered"
                          (appState.challengeLog || [])
                            .filter(e => e.type === 'distance')
                            .forEach(e => {
                              const km = parseFloat(String(e.outcome).match(/([\d.]+)\s*km/i)?.[1]);
                              if (!isNaN(km)) at(e.date).km = Math.round(((at(e.date).km || 0) + km) * 10) / 10;
                            });

                          (appState.calories?.history || []).forEach(e => {
                            at(e.date).consumed = e.consumed;
                            at(e.date).burnt = e.burnt;
                          });

                          (appState.weight?.history || []).forEach(e => { at(e.date).kg = e.kg; });

                          const HEADERS = ['Date', 'Daily Steps', 'Distance Covered (workout)',
                                           'Daily calories (consumed)', 'Daily calories (burnt)', 'Daily Weight'];

                          const rows = [...byDate.values()]
                            .sort((a, b) => (a.date < b.date ? 1 : -1))   // newest first
                            .map(r => ({
                              [HEADERS[0]]: r.date,
                              [HEADERS[1]]: r.steps ?? '',
                              [HEADERS[2]]: r.km ?? '',
                              [HEADERS[3]]: r.consumed ?? '',
                              [HEADERS[4]]: r.burnt ?? '',
                              [HEADERS[5]]: r.kg ?? '',
                            }));

                          const ws = XLSX.utils.json_to_sheet(rows, { header: HEADERS });

                          // bold the header row
                          HEADERS.forEach((_, i) => {
                            const cell = ws[XLSX.utils.encode_cell({ r: 0, c: i })];
                            if (cell) cell.s = {
                              font: { bold: true },
                              alignment: { vertical: 'center', wrapText: true },
                            };
                          });
                          ws['!cols'] = [{ wch: 12 }, { wch: 12 }, { wch: 24 }, { wch: 24 }, { wch: 22 }, { wch: 13 }];

                          const wb = XLSX.utils.book_new();
                          XLSX.utils.book_append_sheet(wb, ws, 'Daily Log');
                          XLSX.writeFile(wb, `pokemon-walker-${todayString()}.xlsx`);
                        }}
                      >
                        ⬇ Excel
                      </button>
                    )}
                  </div>
                  <div className="pw-ip-body">
                    {/* today only reaches stepHistory at midnight, so fold it in here —
                        the weight, water and calorie logs already show the current day */}

                    {/* Backup — the whole save lives in one browser key */}
                    <div className="bk-row">
                      <button className="bk-btn bk-dl" onClick={handleDownloadSave}>⬇ Download save</button>
                      <button className="bk-btn" onClick={() => restoreInputRef.current?.click()}>⬆ Restore</button>
                      <input
                        ref={restoreInputRef}
                        type="file"
                        accept="application/json,.json"
                        style={{ display: 'none' }}
                        onChange={e => { handleRestoreSave(e.target.files?.[0]); e.target.value = ''; }}
                      />
                    </div>
                    {restoreMsg && <div className="bk-msg">{restoreMsg}</div>}

                    {/* Steps dropdown */}
                    {(() => {
                      const byDate = {};
                      (appState.stepHistory || []).forEach(e => { byDate[e.date] = e.steps; });
                      if (appState.todayDate && appState.todaySteps) byDate[appState.todayDate] = appState.todaySteps;
                      const allRows = Object.entries(byDate)
                        .map(([date, steps]) => ({ date, steps }))
                        .sort((a, b) => (a.date < b.date ? 1 : -1));
                      const logMonths = [...new Set(allRows.map(e => e.date.slice(0, 7)))].sort().reverse();
                      // a month that has since been deleted must not strand the filter
                      const activeMonth = logMonths.includes(stepsLogMonth) ? stepsLogMonth : '';
                      const stepRows = activeMonth ? allRows.filter(e => e.date.startsWith(activeMonth)) : allRows;
                      const shownTotal = stepRows.reduce((s, e) => s + e.steps, 0);
                      return (
                      <>
                    <button className="log-section-toggle" onClick={() => setShowLogStepsDropdown(p => !p)}>
                      Daily Steps · {stepRows.length}
                      <span className="log-section-chevron">{showLogStepsDropdown ? '▲' : '▼'}</span>
                    </button>
                    {showLogStepsDropdown && (
                      <>
                        <div className="sh-filter">
                          <select
                            className="wg-select sh-month"
                            value={activeMonth}
                            onChange={e => setStepsLogMonth(e.target.value)}
                          >
                            <option value="">All months</option>
                            {logMonths.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
                          </select>
                          <span className="sh-filter-sum">
                            {stepRows.length} day{stepRows.length === 1 ? '' : 's'} · {shownTotal.toLocaleString()} steps
                          </span>
                        </div>
                        {stepRows.length === 0 ? (
                          <div className="sh-empty">No steps logged yet.</div>
                        ) : (
                          <table className="sh-table">
                            <thead>
                              <tr>
                                <th className="sh-th">Date</th>
                                <th className="sh-th sh-th-right">Steps</th>
                              </tr>
                            </thead>
                            <tbody>
                              {stepRows.map((entry, i) => (
                                <tr key={i} className={`sh-row${entry.steps >= 10000 ? ' sh-row-10k' : ''}`}>
                                  <td className="sh-td">{fmtDMY(entry.date)}</td>
                                  <td className="sh-td sh-td-right">{entry.steps.toLocaleString()}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </>
                    )}
                      </>
                      );
                    })()}


                    {/* Monthly steps — stepHistory rolled up by month */}
                    {(() => {
                      const totals = {};
                      (appState.stepHistory || []).forEach(e => {
                        const m = e.date.slice(0, 7);
                        totals[m] = (totals[m] || 0) + e.steps;
                      });
                      // today isn't in history until the midnight rollover
                      if (appState.todayDate && appState.todaySteps) {
                        const m = appState.todayDate.slice(0, 7);
                        totals[m] = (totals[m] || 0) + appState.todaySteps;
                      }
                      const months = Object.keys(totals).sort().reverse();
                      return (
                        <>
                          <button className="log-section-toggle" style={{ marginTop: 6 }} onClick={() => setShowLogMonthlyDropdown(p => !p)}>
                            Monthly Steps · {months.length}
                            <span className="log-section-chevron">{showLogMonthlyDropdown ? '▲' : '▼'}</span>
                          </button>
                          {showLogMonthlyDropdown && (
                            months.length === 0
                              ? <div className="sh-empty">No history yet.</div>
                              : (
                                <>
                                <div className="wg-open-row">
                                  <button className="wg-open-btn" onClick={() => setShowWormGraph(true)}>
                                    📈 Worm Graph
                                  </button>
                                </div>
                                <table className="sh-table">
                                  <thead>
                                    <tr>
                                      <th className="sh-th">Month</th>
                                      <th className="sh-th sh-th-right">Steps</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {months.map(m => (
                                      <tr key={m} className="sh-row">
                                        <td className="sh-td">{monthLabel(m)}</td>
                                        <td className="sh-td sh-td-right">{totals[m].toLocaleString()}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                                </>
                              )
                          )}
                        </>
                      );
                    })()}

                    {/* Completed challenges dropdown */}
                    {(() => {
                      const typeLabel = {
                        fasting: '🍽️ Fasting',
                        sugar: '🍬 Sugar Control',
                        timing: '🕗 Timing',
                        wifeChallenge: '🏅 Wife Challenge',
                        debtTrap: '🏦 Debt Trap',
                        wedding: '💍 Wedding Challenge',
                        rnChallenge: '🤝 Rakshit & Neha',
                        prudhviChallenge: '💍 Prudhvi\'s Engagement',
                        prudhviWeddingChallenge: '💒 Prudhvi\'s Wedding',
                        singaporeTrip: '✈️ Singapore Trip',
                        novChallenge: '📅 November 20/30 Challenge',
                        decChallenge: '🎄 December Step Spread',
                        runChallenge: '🏃 5×5K Outside',
                        weightGoal: '⚖️ Reach 95kg',
                        steelMonth: '⚙️ Steel Month',
                        bronzeMonth: '🥉 Bronze Month',
                        silverMonth: '🥈 Silver Month',
                        shinySilverMonth: '✨ Shiny Silver',
                        superSilverMonth: '💫 Super Shiny Silver',
                        goldenMonth: '🥇 Gold Month',
                        shinyGoldMonth: '🌟 Shiny Gold',
                        superGoldMonth: '⭐ Super Shiny Gold',
                        diamondMonth: '💎 Diamond Month',
                        sweets: '🍫 50 Day No Sweets',
                        ganji: '🍚 100 Day Ganji',
                        acv: '🍶 100 Day ACV PQR +',
                        twoMeals: '🍛 100 Day 2 Meals',
                        eatWindow: '⏳ 100 Day Eating Window',
                        water: '💧 Water Intake',
                      };
                      const allLog = appState.challengeLog || [];
                      // calories get their own dropdown below, with the full consumed/burnt breakdown
                      const challengeEntries = allLog.filter(e => e.type !== 'milestone' && e.type !== 'distance' && e.type !== 'calories');
                      const milestoneEntries = allLog.filter(e => e.type === 'milestone');
                      const distanceEntries = allLog.filter(e => e.type === 'distance');
                      const tierColor = t => ({ common: '#7a7a8a', rare: '#1a6fb5', epic: '#7c3aed', legendary: '#b8860b' }[t] || '#444');
                      const renderRow = (entry, i) => {
                        const isLoss = /failed|broke|lost|defaulted/i.test(entry.outcome);
                        return (
                          <div key={i} className="clog-row">
                            <div className="clog-row-top">
                              <span className="clog-type">{typeLabel[entry.type] || entry.type}</span>
                              <span className="clog-tier" style={{ color: tierColor(entry.tier) }}>{entry.tier}</span>
                              <span className="clog-date">{entry.date}</span>
                            </div>
                            <div className="clog-outcome" style={{ color: isLoss ? '#dc2626' : '#15803d' }}>{entry.outcome}</div>
                          </div>
                        );
                      };
                      return (
                        <>
                          <button className="log-section-toggle" style={{ marginTop: 8 }} onClick={() => setShowLogChallengesDropdown(p => !p)}>
                            Challenges · {challengeEntries.length}
                            <span className="log-section-chevron">{showLogChallengesDropdown ? '▲' : '▼'}</span>
                          </button>
                          {showLogChallengesDropdown && (() => {
                            // derived, not logged: the card's own state says whether it is
                            // running, so this can never drift from the panel above
                            const rz = appState.rameez || {};
                            const rzDays = Object.keys(rz.log || {}).length;
                            return (
                              <>
                                {rz.discontinued && (
                                  <div className="clog-row" style={{ marginBottom: 6 }}>
                                    <div className="clog-head">
                                      <span className="clog-type">🧭 Rameez Sir · 100 Day Fitness</span>
                                      <span className="clog-tier" style={{ color: '#9ca3af' }}>discontinued</span>
                                    </div>
                                    <div className="clog-outcome" style={{ color: '#6b7280' }}>
                                      {rzDays} day{rzDays === 1 ? '' : 's'} logged — nothing deleted, the record is kept.
                                    </div>
                                    <button className="evo-open" onClick={handleResumeRameez}>Resume</button>
                                  </div>
                                )}
                                {challengeEntries.length === 0 && !rz.discontinued
                                  ? <div className="sh-empty">No challenges completed yet.</div>
                                  : <div className="clog-list">{challengeEntries.map(renderRow)}</div>}
                              </>
                            );
                          })()}
                          <button className="log-section-toggle" style={{ marginTop: 6 }} onClick={() => setShowLogMilestonesDropdown(p => !p)}>
                            Milestones · {milestoneEntries.length}
                            <span className="log-section-chevron">{showLogMilestonesDropdown ? '▲' : '▼'}</span>
                          </button>
                          {showLogMilestonesDropdown && (
                            milestoneEntries.length === 0
                              ? <div className="sh-empty">No milestones claimed yet.</div>
                              : <div className="clog-list">{milestoneEntries.map(renderRow)}</div>
                          )}
                          <button className="log-section-toggle" style={{ marginTop: 6 }} onClick={() => setShowLogDistanceDropdown(p => !p)}>
                            Distance Covered by Working Out · {distanceEntries.length}
                            <span className="log-section-chevron">{showLogDistanceDropdown ? '▲' : '▼'}</span>
                          </button>
                          {showLogDistanceDropdown && (
                            distanceEntries.length === 0
                              ? <div className="sh-empty">No runs logged yet.</div>
                              : <div className="clog-list">{distanceEntries.map(renderRow)}</div>
                          )}

                          {/* Daily calories — from the calories tracker's own history */}
                          {(() => {
                            const calHistory = appState.calories?.history || [];
                            return (
                              <>
                                <button className="log-section-toggle" style={{ marginTop: 6 }} onClick={() => setShowLogCaloriesDropdown(p => !p)}>
                                  Daily Calories · {calHistory.length}
                                  <span className="log-section-chevron">{showLogCaloriesDropdown ? '▲' : '▼'}</span>
                                </button>
                                {showLogCaloriesDropdown && (
                                  calHistory.length === 0
                                    ? <div className="sh-empty">No days logged yet.</div>
                                    : (
                                      <table className="sh-table cal-log-table">
                                        <thead>
                                          <tr>
                                            <th className="sh-th">Date</th>
                                            <th className="sh-th sh-th-right">In</th>
                                            <th className="sh-th sh-th-right">Burnt</th>
                                            <th className="sh-th sh-th-right">Net</th>
                                            <th className="sh-th sh-th-right">Buddy</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {calHistory.map((h, i) => {
                                            const over = h.over > 0;
                                            return (
                                              <tr key={i} className={`sh-row${over ? '' : ' sh-row-10k'}`}>
                                                <td className="sh-td">{h.date}</td>
                                                <td className="sh-td sh-td-right">{(h.consumed || 0).toLocaleString()}</td>
                                                <td className="sh-td sh-td-right">{(h.burnt || 0).toLocaleString()}</td>
                                                <td className="sh-td sh-td-right" style={{ color: over ? '#dc2626' : '#15803d', fontWeight: 700 }}>
                                                  {(h.net || 0).toLocaleString()}
                                                </td>
                                                <td className="sh-td sh-td-right" style={{ color: over ? '#dc2626' : '#15803d' }}>
                                                  {over ? `−${h.over.toLocaleString()}` : '+2,000'}
                                                </td>
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    )
                                )}
                              </>
                            );
                          })()}

                          {/* Daily weight — newest first, from WEIGHT_LOG_START onward */}
                          {(() => {
                            const rows = (appState.weight?.history || [])
                              .filter(e => e.date >= WEIGHT_LOG_START)
                              .slice()
                              .sort((a, b) => (a.date < b.date ? 1 : -1));   // history is stored oldest-first
                            return (
                              <>
                                <button className="log-section-toggle" style={{ marginTop: 6 }} onClick={() => setShowLogWeightDropdown(p => !p)}>
                                  Daily Weight · {rows.length}
                                  <span className="log-section-chevron">{showLogWeightDropdown ? '▲' : '▼'}</span>
                                </button>
                                {showLogWeightDropdown && (
                                  rows.length === 0
                                    ? <div className="sh-empty">No weight logged yet.</div>
                                    : (
                                      <>
                                      <div className="wg-open-row">
                                        <button className="wg-open-btn" onClick={() => setShowWeightGraph(true)}>
                                          📈 Graph
                                        </button>
                                      </div>
                                      <table className="sh-table">
                                        <thead>
                                          <tr>
                                            <th className="sh-th">Date</th>
                                            <th className="sh-th sh-th-right">Weight</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {rows.map(e => (
                                            <tr key={e.date} className="sh-row">
                                              <td className="sh-td">{e.date}</td>
                                              <td className="sh-td sh-td-right">{e.kg.toFixed(1)} kg</td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                      </>
                                    )
                                )}

                                {/* Daily water — from the history the card now keeps */}
                                {(() => {
                                  const wRows = [...(appState.water?.history || [])]
                                    .sort((a, b) => (a.date < b.date ? 1 : -1));
                                  return (
                                    <>
                                      <button className="log-section-toggle" style={{ marginTop: 6 }} onClick={() => setShowLogWaterDropdown(p => !p)}>
                                        Daily Water · {wRows.length}
                                        <span className="log-section-chevron">{showLogWaterDropdown ? '▲' : '▼'}</span>
                                      </button>
                                      {showLogWaterDropdown && (
                                        wRows.length === 0
                                          ? <div className="sh-empty">No water logged yet.</div>
                                          : (
                                            <table className="sh-table">
                                              <thead>
                                                <tr>
                                                  <th className="sh-th">Date</th>
                                                  <th className="sh-th sh-th-right">Water</th>
                                                </tr>
                                              </thead>
                                              <tbody>
                                                {wRows.map(e => (
                                                  <tr key={e.date} className={`sh-row${e.ml >= WATER_GOAL_ML ? ' sh-row-10k' : ''}`}>
                                                    <td className="sh-td">{e.date}</td>
                                                    <td className="sh-td sh-td-right">{(e.ml / 1000).toFixed(2)} L</td>
                                                  </tr>
                                                ))}
                                              </tbody>
                                            </table>
                                          )
                                      )}
                                    </>
                                  );
                                })()}
                              </>
                            );
                          })()}
                        </>
                      );
                    })()}

                  </div>
                </div>
              )}
              </div>{/* end gba-screen-main */}
            </div>{/* end gba-screen */}
          </div>{/* end gba-bezel */}
          <div className="gba-brand-bar">
            <span className="gba-brand-text">GAME BOY ADVANCE</span>
            <span className="gba-brand-sub">POKÉMON WALKER</span>
          </div>
        </div>

        {/* Right panel — A/B + Quit */}
        <div className="gba-right-panel">
          <div className="gba-shoulder-r">R</div>
          <div className="gba-ab-group">
            <div className="gba-btn-b">B</div>
            <div className="gba-btn-a">A</div>
          </div>
          <div className="gba-speaker-grille">
            {Array.from({ length: 18 }).map((_, i) => <div key={i} className="gba-speaker-dot" />)}
          </div>
          <button className="gba-mini-btn" onClick={onStop}>QUIT</button>
        </div>

      </div>
    </div>
  );
}
