import React, { useState, useEffect, useMemo } from 'react';
import { RefreshCw, AlertTriangle, ShieldAlert, BookOpen } from 'lucide-react';

// === 新版 Google Sheet (AOV ver202612) CSV 連結 ===
const SHEET_ID = "1h8Xj7t0-3pt0lPRDbdYx9HA94atbBorqWvm1rEZakbE";
const HERO_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent("Hero")}`;
const TACTICS_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent("line up")}`;

// 安全比對中文文字是否包含某英雄名稱（避免「蘇」誤判為「蘇離」）
const textContainsHero = (text, heroName) => {
  if (!text || !heroName) return false;
  if (heroName.startsWith('元流之子')) {
    return text.includes(heroName) || text.includes('元流之子');
  }
  if (heroName.length > 1) return text.includes(heroName);
  const escaped = heroName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(?:^|[、／/（(＋+,，\\s：:])${escaped}(?:$|[、／/）)＋+,，\\s])`);
  return regex.test(text);
};

// 支援儲存格內換行與引號跳脫的完整 CSV 解析器
const parseCSV = (text) => {
  if (!text) return [];
  const rows = [];
  let currentRow = [];
  let currentVal = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1];

    if (inQuotes) {
      if (char === '"' && nextChar === '"') {
        currentVal += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        currentVal += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ',') {
        currentRow.push(currentVal.trim());
        currentVal = '';
      } else if (char === '\r' && nextChar === '\n') {
        currentRow.push(currentVal.trim());
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        i++;
      } else if (char === '\n') {
        currentRow.push(currentVal.trim());
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
      } else {
        currentVal += char;
      }
    }
  }
  if (currentVal.length > 0 || currentRow.length > 0) {
    currentRow.push(currentVal.trim());
    rows.push(currentRow);
  }

  const nonEmptyRows = rows.filter(r => r.some(cell => cell !== ''));
  if (nonEmptyRows.length < 2) return [];
  const headers = nonEmptyRows[0];
  return nonEmptyRows.slice(1).map(values => {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = values[idx] || ""; });
    return obj;
  });
};

// 取得陣容簡稱關鍵字（用於比對 line up counters / line up be counted）
const getCompKeywords = (compName) => {
  if (!compName) return [];
  const keywords = [];
  const parenMatch = compName.match(/（([^）]+)）/);
  if (parenMatch) keywords.push(parenMatch[1]);
  const mainPart = compName.replace(/（[^）]+）/g, '').split('／')[0].trim();
  if (mainPart.length >= 2) keywords.push(mainPart.slice(0, 4));
  return keywords;
};

export default function App() {
  const [HERO_DB, setHERO_DB] = useState([]);
  const [TACTICS_DB, setTACTICS_DB] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [phase, setPhase] = useState('init');
  const [isFirstPick, setIsFirstPick] = useState(true);
  const [gameMode, setGameMode] = useState('ranked'); // 'ranked' (10 Ban) 或 'tournament' (8 Ban 分段)

  const [selectedComp, setSelectedComp] = useState(null);
  const [adjustReason, setAdjustReason] = useState("");

  const [bannedHeroes, setBannedHeroes] = useState([]);
  const [ourPicks, setOurPicks] = useState([]);
  const [enemyPicks, setEnemyPicks] = useState([]);

  const BLUE_ORDER = [0, 1, 1, 0, 0, 1, 1, 0, 0, 1];
  const RED_ORDER  = [1, 0, 0, 1, 1, 0, 0, 1, 1, 0];

  const currentTurn = ourPicks.length + enemyPicks.length;
  const draftOrder = isFirstPick ? BLUE_ORDER : RED_ORDER;

  const resetApp = () => {
    setPhase('init');
    setOurPicks([]);
    setEnemyPicks([]);
    setBannedHeroes([]);
    setSelectedComp(null);
    setAdjustReason("");
  };

  useEffect(() => {
    const loadData = async () => {
      try {
        setIsLoading(true);
        setLoadError("");
        const [resHero, resTactics] = await Promise.all([
          fetch(HERO_CSV_URL),
          fetch(TACTICS_CSV_URL)
        ]);

        if (!resHero.ok || !resTactics.ok) {
          throw new Error("無法讀取 Google Sheet，請確認共用權限已設為「知道連結的任何人皆可檢視」。");
        }

        const [heroText, tacticsText] = await Promise.all([
          resHero.text(),
          resTactics.text()
        ]);

        const formattedHeroes = parseCSV(heroText)
          .filter(obj => obj.hero_id && obj.hero_name)
          .map(obj => {
            const rolesArr = obj.primary_roles
              ? obj.primary_roles.split(/[,，]/).map(r => r.trim()).filter(Boolean)
              : ['其他'];
            const trapRaw = (obj.is_trap || "").trim();
            const isMeta = ['true', 'yes', '1', '是'].includes((obj.is_meta || obj['強勢角'] || obj['萬金油'] || "").trim().toLowerCase());
            return {
              id: obj.hero_id,
              name: obj.hero_name,
              english_name: obj.english_name || "",
              role: rolesArr[0],
              roles: rolesArr,
              countersText: obj.counters || "",
              beCountedText: obj['be counted'] || obj.be_counted || "",
              trap: trapRaw.toLowerCase() === 'true',
              trapNote: trapRaw && trapRaw.toLowerCase() !== 'false' && trapRaw.toLowerCase() !== 'true' ? trapRaw : "",
              is_meta: isMeta,
              damage_type: obj.damage_type || "",
              has_true_damage: (obj.has_true_damage || "").trim().toLowerCase() === 'yes'
            };
          });

        const formattedTactics = parseCSV(tacticsText)
          .filter(obj => obj.line_up_name || obj.comp_name)
          .map((obj, idx) => {
            const compName = obj.line_up_name || obj.comp_name;
            const coreText = obj.core_heroes || "";
            const weakText = `${obj.weaknesses || ""} ${obj['line up be counted'] || ""}`;

            // 從 core_heroes 文字自動解析「必備核心」與「連動英雄」
            const coreHeroIds = [];
            const synergyHeroIds = [];
            formattedHeroes.forEach(h => {
              if (textContainsHero(coreText, h.name)) {
                const isMandatory = coreText.includes(`${h.name}（必備`);
                if (isMandatory) coreHeroIds.push(h.id);
                else synergyHeroIds.push(h.id);
              }
            });

            // 從 weaknesses 與 line up be counted 自動解析「懼怕／建議禁用」英雄
            const mustBanIds = [];
            formattedHeroes.forEach(h => {
              if (!coreHeroIds.includes(h.id) && !synergyHeroIds.includes(h.id) && textContainsHero(weakText, h.name)) {
                mustBanIds.push(h.id);
              }
            });

            return {
              comp_id: obj.comp_id || `comp_${idx + 1}`,
              comp_name: compName,
              core_heroes_text: coreText,
              core_hero_ids: coreHeroIds,
              synergy_hero_ids: synergyHeroIds,
              must_ban: mustBanIds,
              peak_phase: obj.peak_phase || "",
              representative_teams: obj.representative_teams || "",
              precautions: obj.precautions || "",
              early_mid_late_guide: obj.early_mid_late_guide || "",
              advantage_comp: obj.strengths || obj.advantage_comp || "",
              disadvantage_comp: obj.weaknesses || obj.disadvantage_comp || "",
              advantage_vs_text: obj['line up counters'] || "",
              disadvantage_vs_text: obj['line up be counted'] || ""
            };
          });

        setHERO_DB(formattedHeroes);
        setTACTICS_DB(formattedTactics);
        setIsLoading(false);
      } catch (err) {
        console.error(err);
        setLoadError(err.message || "資料庫同步失敗，請稍後再試。");
        setIsLoading(false);
      }
    };
    loadData();
  }, []);

  const predictedEnemyComps = useMemo(() => {
    if (enemyPicks.length === 0 || TACTICS_DB.length === 0) return [];
    return TACTICS_DB.map(comp => {
      let matchScore = 0;
      let matchReasons = [];
      const matchedCores = enemyPicks.filter(e => comp.core_hero_ids.includes(e.id));
      if (matchedCores.length > 0) {
        matchScore += matchedCores.length * 50;
        matchReasons.push(`核心:${matchedCores.map(p => p.name).join(',')}`);
      }
      const pickedSynergies = enemyPicks.filter(e => comp.synergy_hero_ids.includes(e.id));
      if (pickedSynergies.length > 0) {
        matchScore += pickedSynergies.length * 20;
        matchReasons.push(`連動:${pickedSynergies.map(p => p.name).join(',')}`);
      }
      return { ...comp, matchScore, matchReasons };
    }).filter(comp => comp.matchScore > 0).sort((a, b) => b.matchScore - a.matchScore);
  }, [enemyPicks, TACTICS_DB]);

  const finalEnemyComp = predictedEnemyComps.length > 0 ? predictedEnemyComps[0] : null;

  const handleBanComplete = () => {
    const bannedCore = bannedHeroes.find(b => selectedComp?.core_hero_ids.includes(b.id));

    if (bannedCore) {
      setAdjustReason(`必備核心英雄 [${bannedCore.name}] 被禁用，請調整陣容！`);
      setPhase('adjust_comp');
    } else if (gameMode === 'tournament' && currentTurn === 6) {
      setAdjustReason(`第二階段 Ban 角結束！請參考最新 8 Ban 與雙方前 3 選狀態，決定最後 2 選是否轉陣！`);
      setPhase('adjust_comp');
    } else {
      setPhase('draft');
    }
  };

  const handlePick = (hero) => {
    let newOurPicks = [...ourPicks];
    let newEnemyPicks = [...enemyPicks];

    if (draftOrder[currentTurn] === 0) newOurPicks.push(hero);
    else newEnemyPicks.push(hero);

    setOurPicks(newOurPicks);
    setEnemyPicks(newEnemyPicks);

    const nextTurn = currentTurn + 1;

    if (nextTurn === 10) {
      setPhase('analysis');
      return;
    }

    if (gameMode === 'tournament' && nextTurn === 6) {
      setPhase('ban');
      return;
    }

    if (draftOrder[currentTurn] === 1) {
      if (!isFirstPick && nextTurn === 1) {
        setAdjustReason(`敵方首搶了 [${hero.name}]，請根據預測，決定我方針對體系！`);
        setPhase('adjust_comp');
        return;
      }
      if (selectedComp && selectedComp.core_hero_ids.includes(hero.id)) {
        setAdjustReason(`糟糕！我方必備核心 [${hero.name}] 被敵方搶走，請立即轉陣！`);
        setPhase('adjust_comp');
        return;
      }
    }
  };

  const removePick = (heroId, isOurSide) => {
    let newOur = [...ourPicks];
    let newEnemy = [...enemyPicks];

    if (isOurSide) newOur = newOur.filter(p => p.id !== heroId);
    else newEnemy = newEnemy.filter(p => p.id !== heroId);

    setOurPicks(newOur);
    setEnemyPicks(newEnemy);

    const newTurn = newOur.length + newEnemy.length;
    if (gameMode === 'tournament' && newTurn < 6 && bannedHeroes.length > 4) {
      setBannedHeroes(bannedHeroes.slice(0, 4));
    }
  };

  // 排位賽改為 10 Ban，冠軍賽維持 4 Ban -> 8 Ban 分段
  const maxBans = gameMode === 'tournament' ? (currentTurn >= 6 ? 8 : 4) : 10;
  const isPhase2Ban = gameMode === 'tournament' && currentTurn >= 6;
  const enemyFilledRoles = enemyPicks.map(p => p.roles[0]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-6 text-center">
        <div>
          <div className="text-lg font-bold text-blue-400 mb-2">正在同步 2026/12 最新教練資料庫...</div>
          <div className="text-xs text-slate-400">載入 Hero 與 line up 戰術資料中</div>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-6 text-center">
        <div className="bg-red-950/50 border border-red-500/40 p-5 rounded-xl max-w-sm">
          <AlertTriangle className="mx-auto text-red-400 mb-3" size={32} />
          <div className="font-bold text-red-300 mb-2">資料讀取失敗</div>
          <div className="text-xs text-slate-300 mb-4">{loadError}</div>
          <button onClick={() => window.location.reload()} className="bg-blue-600 px-4 py-2 rounded-lg text-sm font-bold">
            重新載入
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-900 text-white font-sans p-4 max-w-md mx-auto flex flex-col selection:bg-blue-500/30">

      {/* ================= 階段一：初始化與模式選擇 ================= */}
      {phase === 'init' && (
        <div className="text-center pt-10">
          <h1 className="text-2xl font-bold mb-2 tracking-wider">傳說對決 BP 決策系統</h1>
          <p className="text-xs text-slate-400 mb-8">已同步 {HERO_DB.length} 位英雄 / {TACTICS_DB.length} 套版本體系</p>

          <div className="bg-slate-800/80 p-5 rounded-2xl mb-6 border border-slate-700 shadow-lg">
            <h2 className="text-lg font-bold text-blue-400 mb-4 border-b border-slate-600 pb-2">排位賽模式 (10 Ban)</h2>
            <div className="flex gap-4">
              <button onClick={() => { setGameMode('ranked'); setIsFirstPick(true); setPhase('initial_comp'); }} className="flex-1 bg-blue-600 hover:bg-blue-500 active:scale-95 p-4 rounded-xl font-bold transition-all">藍方首選</button>
              <button onClick={() => { setGameMode('ranked'); setIsFirstPick(false); setPhase('initial_comp'); }} className="flex-1 bg-red-600 hover:bg-red-500 active:scale-95 p-4 rounded-xl font-bold transition-all">紅方後選</button>
            </div>
          </div>

          <div className="bg-slate-800/80 p-5 rounded-2xl border border-slate-700 shadow-lg relative overflow-hidden">
            <div className="absolute top-0 right-0 bg-yellow-500 text-slate-900 text-[10px] font-bold px-2 py-1 rounded-bl-lg">進階</div>
            <h2 className="text-lg font-bold text-yellow-400 mb-4 border-b border-slate-600 pb-2">冠軍賽模式 (8 Ban 分段)</h2>
            <div className="flex gap-4">
              <button onClick={() => { setGameMode('tournament'); setIsFirstPick(true); setPhase('initial_comp'); }} className="flex-1 bg-blue-600 hover:bg-blue-500 active:scale-95 p-4 rounded-xl font-bold transition-all">藍方首選</button>
              <button onClick={() => { setGameMode('tournament'); setIsFirstPick(false); setPhase('initial_comp'); }} className="flex-1 bg-red-600 hover:bg-red-500 active:scale-95 p-4 rounded-xl font-bold transition-all">紅方後選</button>
            </div>
          </div>
        </div>
      )}

      {/* ================= 階段二：初始陣容選擇 ================= */}
      {phase === 'initial_comp' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-4 shrink-0">
            <div className="inline-block bg-slate-800 text-slate-300 text-xs px-3 py-1 rounded-full mb-2 border border-slate-600">
              {gameMode === 'tournament' ? '🏆 冠軍賽模式 (8 Ban 分段)' : '⚔️ 排位賽模式 (10 Ban)'}
            </div>
            <h2 className="font-bold text-xl text-yellow-400 tracking-wide">Step 1: 選擇初始戰術體系</h2>
          </div>
          <div className="space-y-3 overflow-y-auto flex-1 pb-4">
            {TACTICS_DB.map(comp => (
              <button key={comp.comp_id} onClick={() => { setSelectedComp(comp); setPhase('ban'); }} className="w-full bg-slate-800 p-4 rounded-xl border border-slate-700 hover:border-blue-500 text-left transition-all active:scale-98">
                <div className="font-bold text-base text-white mb-1">{comp.comp_name}</div>
                {comp.peak_phase && (
                  <div className="text-[11px] text-blue-300 mb-1.5">⏱️ 強勢期：{comp.peak_phase}</div>
                )}
                {comp.must_ban.length > 0 && (
                  <div className="text-[11px] text-red-400 mt-1 flex items-start gap-1">
                    <ShieldAlert size={14} className="shrink-0 mt-0.5" />
                    <span>懼怕/建議禁用: {comp.must_ban.slice(0, 6).map(id => HERO_DB.find(h => h.id === id)?.name).filter(Boolean).join(', ')}</span>
                  </div>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ================= 階段三：智慧 Ban 角 ================= */}
      {phase === 'ban' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-4 shrink-0">
            <h2 className="font-bold text-xl text-red-400 tracking-wide mb-1">
              {gameMode === 'tournament'
                ? (currentTurn >= 6 ? "Step 3: 第二階段禁用 (Phase 2)" : "Step 2: 第一階段禁用 (Phase 1)")
                : "Step 2: 禁用英雄 (10 Ban 盲禁)"}
            </h2>
            <p className="text-xs text-slate-400">
              {gameMode === 'tournament'
                ? (currentTurn >= 6
                  ? `順序：紅 → 藍 → 紅 → 藍 (${bannedHeroes.length} / ${maxBans})`
                  : `順序：藍 → 紅 → 藍 → 紅 (${bannedHeroes.length} / ${maxBans})`)
                : `雙方同時禁用 (${bannedHeroes.length} / ${maxBans})，若重複禁角可少於 10 隻`}
            </p>
            <div className="mt-2 bg-slate-800/80 p-2 rounded-lg text-xs text-left border border-slate-700 flex justify-between items-center">
              <span><span className="text-yellow-400 font-bold">🎯 我方陣容：</span>{selectedComp?.comp_name}</span>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 overflow-y-auto pr-1 flex-1 pb-4">
            {[...HERO_DB]
              .filter(h => !ourPicks.some(p => p.id === h.id) && !enemyPicks.some(e => e.id === h.id))
              .sort((a, b) => {
                // 邏輯1：若是第二階段 Ban，把敵方已經選過路線的英雄沉底
                const aIsEnemyFilled = isPhase2Ban && a.roles.every(r => enemyFilledRoles.includes(r));
                const bIsEnemyFilled = isPhase2Ban && b.roles.every(r => enemyFilledRoles.includes(r));
                if (aIsEnemyFilled !== bIsEnemyFilled) return aIsEnemyFilled ? 1 : -1;

                // 邏輯2：懼怕的英雄置頂
                const aMust = selectedComp?.must_ban.includes(a.id) ? 1 : 0;
                const bMust = selectedComp?.must_ban.includes(b.id) ? 1 : 0;
                if (aMust !== bMust) return bMust - aMust;

                // 邏輯3：強勢角優先提示，我方體系英雄往後擺
                const aSys = (selectedComp?.core_hero_ids.includes(a.id) || selectedComp?.synergy_hero_ids.includes(a.id)) ? 1 : 0;
                const bSys = (selectedComp?.core_hero_ids.includes(b.id) || selectedComp?.synergy_hero_ids.includes(b.id)) ? 1 : 0;
                if (aSys !== bSys) return aSys - bSys;

                return (b.is_meta ? 1 : 0) - (a.is_meta ? 1 : 0);
              })
              .map(h => {
                const isBanned = bannedHeroes.find(b => b.id === h.id);
                const isMustBan = selectedComp?.must_ban.includes(h.id);
                const isOurSystem = selectedComp?.core_hero_ids.includes(h.id) || selectedComp?.synergy_hero_ids.includes(h.id);
                const isEnemyFilled = isPhase2Ban && h.roles.every(r => enemyFilledRoles.includes(r));

                let borderColor = 'border-slate-700';
                let badge = null;
                let visualClass = '';

                if (isEnemyFilled) {
                  visualClass = 'opacity-30 grayscale';
                } else if (isMustBan) {
                  borderColor = 'border-red-500 shadow-[0_0_8px_rgba(239,68,68,0.5)]';
                  badge = '極度懼怕';
                } else if (!isOurSystem && h.is_meta) {
                  borderColor = 'border-amber-600/50';
                  badge = '強勢建議';
                }

                return (
                  <button
                    key={h.id}
                    onClick={() => {
                      if (isBanned) setBannedHeroes(bannedHeroes.filter(b => b.id !== h.id));
                      else if (bannedHeroes.length < maxBans) setBannedHeroes([...bannedHeroes, h]);
                    }}
                    className={`relative p-2 rounded-lg text-center transition-all border flex flex-col justify-center min-h-[60px] ${
                      isBanned ? 'bg-red-950/80 border-red-500 text-red-400 scale-95 opacity-25 grayscale' : `bg-slate-800 text-slate-200 hover:bg-slate-700 ${borderColor} ${visualClass}`
                    }`}
                  >
                    <span className="font-bold text-sm">{h.name}</span>
                    <span className="text-[9px] text-slate-400">{h.roles[0]}</span>
                    {!isBanned && badge && !isEnemyFilled && (
                      <span className={`absolute -top-2 -right-2 text-[9px] px-1.5 py-0.5 rounded-full text-white ${isMustBan ? 'bg-red-600' : 'bg-amber-600'}`}>{badge}</span>
                    )}
                  </button>
                );
              })}
          </div>

          <button onClick={handleBanComplete} className="w-full bg-red-600 hover:bg-red-500 active:scale-95 transition-all p-4 rounded-xl font-bold text-lg shadow-lg shrink-0 mt-2">
            完成 Ban 角並檢驗陣容
          </button>
        </div>
      )}

      {/* ================= 階段四：動態轉陣 (Adjust Comp) ================= */}
      {phase === 'adjust_comp' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-4 shrink-0 bg-red-950/40 p-4 rounded-xl border border-red-500/30">
            <AlertTriangle className="mx-auto text-red-400 mb-2" size={32} />
            <h2 className="font-bold text-lg text-red-400 mb-1">戰術需重新評估</h2>
            <p className="text-xs text-red-200">{adjustReason}</p>
          </div>

          {predictedEnemyComps.length > 0 && (
            <div className="mb-4 p-3 bg-slate-800/80 rounded-lg border border-slate-700 shrink-0">
              <div className="text-[11px] text-slate-400 mb-1">敵方高機率體系：</div>
              <div className="font-bold text-red-400">{predictedEnemyComps[0].comp_name}</div>
            </div>
          )}

          <h3 className="font-bold text-sm text-slate-300 mb-3 shrink-0">系統推薦轉移陣容：</h3>
          <div className="space-y-3 overflow-y-auto flex-1 pb-4">
            {TACTICS_DB
              .filter(comp => !comp.core_hero_ids.some(cid => bannedHeroes.some(b => b.id === cid) || enemyPicks.some(e => e.id === cid)))
              .map(comp => {
                let score = 0;
                let tags = [];
                if (finalEnemyComp) {
                  const enemyKeywords = getCompKeywords(finalEnemyComp.comp_name);
                  if (enemyKeywords.some(kw => comp.advantage_vs_text.includes(kw))) {
                    score += 200;
                    tags.push('🛡️ 完剋敵方體系');
                  }
                  if (enemyKeywords.some(kw => comp.disadvantage_vs_text.includes(kw))) {
                    score -= 100;
                    tags.push('⚠️ 被敵方體系克制');
                  }
                }
                ourPicks.forEach(p => {
                  if (comp.core_hero_ids.includes(p.id)) { score += 150; tags.push(`延續核心:${p.name}`); }
                  else if (comp.synergy_hero_ids.includes(p.id)) { score += 50; tags.push(`延續連動:${p.name}`); }
                });
                return { ...comp, score, tags };
              })
              .sort((a, b) => b.score - a.score)
              .map(comp => (
                <button key={comp.comp_id} onClick={() => { setSelectedComp(comp); setPhase('draft'); }} className={`w-full p-4 rounded-xl border text-left transition-all active:scale-98 ${comp.score > 0 ? 'bg-blue-950/40 border-blue-500/50' : 'bg-slate-800 border-slate-700'}`}>
                  <div className="flex justify-between items-center mb-1 gap-2">
                    <span className="font-bold text-base">{comp.comp_name}</span>
                    {comp.score > 0 && <span className="text-[10px] bg-blue-600 text-white px-2 py-0.5 rounded-full shrink-0">強烈推薦</span>}
                  </div>
                  <div className="flex flex-wrap gap-1 mt-2">
                    {comp.tags.map((t, i) => (
                      <span key={i} className={`text-[10px] px-1.5 py-0.5 rounded border ${t.includes('被敵方') ? 'bg-red-950/60 text-red-300 border-red-500/40' : 'bg-black/40 text-blue-300 border-blue-500/30'}`}>{t}</span>
                    ))}
                  </div>
                </button>
              ))}
          </div>
          <button onClick={() => setPhase('draft')} className="w-full bg-slate-700 hover:bg-slate-600 p-4 rounded-xl font-bold text-sm mt-2 shrink-0">堅持原陣容 (不更改)</button>
        </div>
      )}

      {/* ================= 階段五：Draft 選角 ================= */}
      {phase === 'draft' && currentTurn < 10 && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          {bannedHeroes.length > 0 && (
            <div className="flex gap-1.5 mb-2 shrink-0 overflow-x-auto text-[10px] items-center bg-slate-950/50 p-1.5 rounded-lg border border-red-900/30">
              <span className="text-red-500 font-bold ml-1 shrink-0">禁用:</span>
              <div className="flex gap-1 whitespace-nowrap">
                {bannedHeroes.map(b => <span key={b.id} className="bg-red-950/80 text-slate-400 px-1.5 py-0.5 rounded border border-red-900/40">{b.name}</span>)}
              </div>
            </div>
          )}

          <div className="flex justify-between items-center mb-3 bg-slate-800/40 p-2 rounded-lg border border-slate-800 text-xs text-slate-400 shrink-0 gap-2">
            <div className="truncate">核心體系: <span className="text-yellow-400 font-bold">{selectedComp ? selectedComp.comp_name : "尚未指定"}</span></div>
            <div className="shrink-0">進度: <span className="text-white font-mono">{currentTurn + 1}</span> / 10 手</div>
          </div>

          <h2 className={`text-center mb-3 font-bold text-lg tracking-wide px-4 py-2 rounded-xl bg-slate-950/40 border shrink-0 ${draftOrder[currentTurn] === 0 ? "text-blue-400 border-blue-500/20" : "text-red-400 border-red-500/20"}`}>
            {draftOrder[currentTurn] === 0 ? "🔵 輪到我方選擇" : "🔴 輪到敵方選擇"}
          </h2>

          <div className="flex gap-2 mb-4 shrink-0 items-start">
            <div className="flex-1 bg-blue-950/30 border border-blue-500/20 rounded-lg p-2 min-h-[70px]">
              <h3 className="text-[11px] font-bold text-blue-400 mb-1.5 border-b border-blue-500/20 pb-1 flex justify-between">
                <span>我方陣容</span><span>{ourPicks.length}/5</span>
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {ourPicks.length === 0 ? <span className="text-[10px] text-slate-500">尚無選擇</span> :
                  ourPicks.map(p => (
                    <button key={p.id} onClick={() => removePick(p.id, true)} className="text-[11px] bg-blue-900/60 text-blue-100 px-1.5 py-0.5 rounded border border-blue-700/50 hover:bg-red-900/80 hover:border-red-500 hover:text-red-200 transition-colors group flex items-center gap-1">
                      {p.name} <span className="opacity-0 group-hover:opacity-100 transition-opacity">✕</span>
                    </button>
                  ))
                }
              </div>
            </div>

            <div className="flex-1 bg-red-950/20 border border-red-500/10 rounded-lg p-2 min-h-[70px]">
              <h3 className="text-[11px] font-bold text-red-400 mb-1.5 border-b border-red-500/10 pb-1 flex justify-between">
                <span>敵方陣容</span><span>{enemyPicks.length}/5</span>
              </h3>
              <div className="flex flex-wrap gap-1.5 mb-2">
                {enemyPicks.length === 0 ? <span className="text-[10px] text-slate-500">尚無選擇</span> :
                  enemyPicks.map(p => (
                    <button key={p.id} onClick={() => removePick(p.id, false)} className="text-[11px] bg-red-900/50 text-red-100 px-1.5 py-0.5 rounded border border-red-800/50 hover:bg-red-700 hover:border-red-400 transition-colors group flex items-center gap-1">
                      {p.name} <span className="opacity-0 group-hover:opacity-100 transition-opacity">✕</span>
                    </button>
                  ))
                }
              </div>

              {predictedEnemyComps.length > 0 && (
                <div className="pt-2 border-t border-red-900/50">
                  <div className="text-[10px] text-red-400/80 mb-1 font-bold">⚠️ 敵方體系預測：</div>
                  {predictedEnemyComps.slice(0, 1).map((pComp, idx) => (
                    <div key={idx} className="text-[10px] bg-black/40 text-red-200 px-1.5 py-1 rounded border border-red-900/50 mb-1">
                      <span className="font-bold text-red-300">{pComp.comp_name}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 overflow-y-auto pr-1 flex-1 pb-4">
            {HERO_DB
              .filter(h => !ourPicks.find(p => p.id === h.id) && !enemyPicks.find(e => e.id === h.id) && !bannedHeroes.find(b => b.id === h.id))
              .map(h => {
                let score = 0;
                let reasons = [];
                const currentTeamPicks = draftOrder[currentTurn] === 0 ? ourPicks : enemyPicks;
                const filledRoles = currentTeamPicks.map(p => p.roles[0]);

                if (h.trap) score -= 2000;

                const isRoleConflict = h.roles.every(r => filledRoles.includes(r));
                if (isRoleConflict && currentTeamPicks.length > 0) {
                  score -= 1000;
                  reasons.push('路線重疊');
                } else if (!isRoleConflict && draftOrder[currentTurn] === 0 && h.is_meta) {
                  score += 300;
                  reasons.push('萬金油/強勢角');
                }

                if (draftOrder[currentTurn] === 0 && selectedComp) {
                  if (selectedComp.core_hero_ids.includes(h.id)) { score += 1000; reasons.push('核心必選'); }
                  else if (selectedComp.synergy_hero_ids.includes(h.id)) { score += 500; reasons.push('陣容連動'); }
                }

                // 依據新版中文 counters / be counted 比對克制關係
                const comparePool = draftOrder[currentTurn] === 0 ? enemyPicks : ourPicks;
                comparePool.forEach(e => {
                  if (textContainsHero(h.countersText, e.name)) {
                    score += 120;
                    reasons.push(`完剋: ${e.name}`);
                  }
                  if (textContainsHero(h.beCountedText, e.name)) {
                    score -= 120;
                    reasons.push(`被剋: ${e.name}`);
                  }
                });

                return { ...h, score, reasons };
              })
              .sort((a, b) => b.score - a.score)
              .map(h => (
                <button key={h.id} onClick={() => handlePick(h)} className={`p-3 rounded-xl text-left shadow transition-all duration-150 active:scale-95 border flex flex-col justify-between ${
                  h.score >= 500 ? 'bg-blue-950/70 border-blue-500 text-blue-200' :
                  h.score > 100 ? 'bg-amber-950/60 border-amber-600/80 text-amber-100' :
                  h.score < 0 ? 'bg-slate-900/40 border-slate-800/40 text-slate-600 opacity-50 grayscale' :
                  'bg-slate-800/80 border-slate-700/60'
                }`}>
                  <div className="flex justify-between items-center mb-1.5">
                    <span className="font-bold text-base">{h.name}</span>
                    <span className="text-[10px] opacity-60 bg-black/30 px-1.5 py-0.5 rounded">{h.roles[0]}</span>
                  </div>

                  {/* 傷害屬性與真傷標記 */}
                  <div className="flex flex-wrap gap-1 mb-2">
                    {h.damage_type && (
                      <span className={`text-[9px] px-1.5 py-0.5 rounded ${
                        h.damage_type === '魔法' ? 'bg-indigo-950 text-indigo-300' :
                        h.damage_type === '混傷' ? 'bg-teal-950 text-teal-300' :
                        'bg-orange-950 text-orange-300'
                      }`}>{h.damage_type}</span>
                    )}
                    {h.has_true_damage && (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-white/15 text-white font-bold">真傷</span>
                    )}
                  </div>

                  <div className="min-h-[18px] flex flex-wrap gap-1 mt-auto">
                    {h.reasons.length > 0 ? h.reasons.map((r, idx) => (
                      <span key={idx} className={`text-[9px] font-medium px-1.5 py-0.5 rounded border ${
                        r.includes('路線重疊') || r.includes('被剋') ? 'bg-red-900/30 text-red-400 border-red-900/50' :
                        r.includes('連動') || r.includes('核心') ? 'bg-blue-900/40 text-blue-300 border-blue-500/30' :
                        r.includes('萬金油') ? 'bg-purple-900/50 text-purple-300 border-purple-500/40' :
                        'bg-black/40 text-yellow-400 border-yellow-500/20'
                      }`}>{r}</span>
                    )) : <span className="text-[9px] text-slate-500 italic">無特定戰術理由</span>}
                  </div>
                </button>
              ))}
          </div>
        </div>
      )}

      {/* ================= 階段六：分析結算 ================= */}
      {phase === 'analysis' && (
        <div className="text-center pt-4 pb-10 flex flex-col h-full">
          <h2 className="text-2xl font-bold text-green-400 mb-6 tracking-wide shrink-0">⚔️ BP 推演完成 ⚔️</h2>

          <div className="flex flex-col gap-4 mb-6 text-left shrink-0">
            <div className="bg-blue-950/30 border border-blue-500/20 p-4 rounded-xl shadow-inner">
              <h3 className="font-bold text-blue-400 border-b border-blue-500/20 pb-2 mb-3 text-base flex items-center justify-between gap-2">
                <span>我方最終陣容</span>
                {selectedComp && <span className="text-xs bg-blue-900/50 text-yellow-400 px-2.5 py-1 rounded border border-blue-700/50">{selectedComp.comp_name}</span>}
              </h3>
              <div className="flex flex-wrap gap-2 mb-3">
                {ourPicks.map((p, i) => (
                  <div key={i} className="text-sm bg-slate-900/50 px-2.5 py-1.5 rounded border border-slate-800 flex items-center gap-1.5">
                    <span className="font-bold">{p.name}</span>
                    <span className="text-[10px] text-blue-400">{p.roles[0]}</span>
                    {p.has_true_damage && <span className="text-[9px] bg-white/15 px-1 rounded">真傷</span>}
                  </div>
                ))}
              </div>
              <div className="text-[11px] text-slate-300 bg-slate-900/40 px-2.5 py-1.5 rounded">
                傷害組成：物理 {ourPicks.filter(p => p.damage_type === '物理').length} ／ 魔法 {ourPicks.filter(p => p.damage_type === '魔法').length} ／ 混傷 {ourPicks.filter(p => p.damage_type === '混傷').length} ｜ 真傷角：{ourPicks.filter(p => p.has_true_damage).length} 隻
              </div>
            </div>

            <div className="bg-red-950/20 border border-red-500/10 p-4 rounded-xl shadow-inner">
              <h3 className="font-bold text-red-400 border-b border-red-500/10 pb-2 mb-3 text-base flex items-center justify-between gap-2">
                <span>敵方最終陣容</span>
                {finalEnemyComp ? <span className="text-xs bg-red-900/40 text-yellow-400 px-2.5 py-1 rounded border border-red-800/50">{finalEnemyComp.comp_name}</span> : <span className="text-xs bg-slate-800 text-slate-400 px-2.5 py-1 rounded border border-slate-700">未知體系</span>}
              </h3>
              <div className="flex flex-wrap gap-2">
                {enemyPicks.map((p, i) => (
                  <div key={i} className="text-sm bg-slate-900/50 px-2.5 py-1.5 rounded border border-slate-800 flex items-center gap-1.5">
                    <span className="font-bold">{p.name}</span>
                    <span className="text-[10px] text-red-400">{p.roles[0]}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* 教練賽前戰略分析面板 */}
          <div className="bg-slate-800/60 border border-yellow-500/30 p-4 rounded-xl text-left mb-8 shadow-lg">
            <h3 className="text-lg font-bold text-yellow-400 mb-4 flex items-center gap-2">
              <BookOpen size={20} /> 教練賽前戰略分析
            </h3>

            {/* Part 1: 雙方陣容優劣勢 */}
            <div className="mb-5">
              <h4 className="text-sm font-bold text-slate-300 border-b border-slate-600 pb-1 mb-3">1. 雙方陣容優劣勢</h4>
              <div className="flex flex-col gap-3">
                <div className="bg-blue-900/20 p-3 rounded-lg border border-blue-800/30 text-xs whitespace-pre-line leading-relaxed">
                  <span className="font-bold text-blue-400 block mb-1.5">【我方】{selectedComp ? selectedComp.comp_name : '未定'}</span>
                  {selectedComp?.peak_phase && <div className="text-blue-200 mb-2"><span className="font-bold">⏱️ 強勢期：</span>{selectedComp.peak_phase}</div>}
                  {selectedComp?.advantage_comp && <div className="text-green-300 mb-2"><span className="font-bold block">✅ 優勢：</span>{selectedComp.advantage_comp}</div>}
                  {selectedComp?.disadvantage_comp && <div className="text-red-300"><span className="font-bold block">⚠️ 劣勢：</span>{selectedComp.disadvantage_comp}</div>}
                </div>

                <div className="bg-red-900/20 p-3 rounded-lg border border-red-800/30 text-xs whitespace-pre-line leading-relaxed">
                  <span className="font-bold text-red-400 block mb-1.5">【敵方】{finalEnemyComp ? finalEnemyComp.comp_name : '未知體系'}</span>
                  {finalEnemyComp?.peak_phase && <div className="text-red-200 mb-2"><span className="font-bold">⏱️ 強勢期：</span>{finalEnemyComp.peak_phase}</div>}
                  {finalEnemyComp?.advantage_comp && <div className="text-green-300 mb-2"><span className="font-bold block">✅ 優勢：</span>{finalEnemyComp.advantage_comp}</div>}
                  {finalEnemyComp?.disadvantage_comp && <div className="text-red-300"><span className="font-bold block">⚠️ 劣勢：</span>{finalEnemyComp.disadvantage_comp}</div>}
                </div>
              </div>
            </div>

            {/* Part 2: 注意事項與前中後期營運指南 */}
            {selectedComp && (selectedComp.precautions || selectedComp.early_mid_late_guide) && (
              <div>
                <h4 className="text-sm font-bold text-slate-300 border-b border-slate-600 pb-1 mb-3">2. 實戰注意事項與營運節奏</h4>
                <div className="bg-slate-900/50 p-3 rounded-lg border border-slate-700 text-xs leading-relaxed whitespace-pre-line space-y-3">
                  {selectedComp.precautions && (
                    <div>
                      <span className="font-bold text-amber-400 block mb-1">⚠️ 注意事項：</span>
                      <span className="text-slate-200">{selectedComp.precautions}</span>
                    </div>
                  )}
                  {selectedComp.early_mid_late_guide && (
                    <div>
                      <span className="font-bold text-purple-400 block mb-1">🗺️ 前／中／後期營運指南：</span>
                      <span className="text-slate-200">{selectedComp.early_mid_late_guide}</span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <button onClick={resetApp} className="w-full bg-blue-600 hover:bg-blue-500 p-4 rounded-xl font-bold text-lg shadow-lg flex items-center justify-center gap-2 active:scale-95 transition-all mt-auto shrink-0">
            <RefreshCw size={20} /> 準備下一局推演
          </button>
        </div>
      )}
    </div>
  );
}
