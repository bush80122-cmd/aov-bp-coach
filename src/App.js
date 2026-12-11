import React, { useState, useEffect, useMemo } from 'react';
import { RefreshCw, AlertTriangle, ShieldAlert, BookOpen, ArrowLeft } from 'lucide-react';

// === 新版 Google Sheet (AOV ver202612) CSV 連結 ===
const SHEET_ID = "1h8Xj7t0-3pt0lPRDbdYx9HA94atbBorqWvm1rEZakbE";
const HERO_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent("Hero")}`;
const TACTICS_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent("line up")}`;

const ROLE_FILTERS = ['中路', '凱撒', '打野', '魔龍', '輔助'];

const QUEUE_OPTIONS = [
  { id: 'solo', label: '單排', desc: '免選體系・依分配路線與敵方選角即時推薦' },
  { id: 'duo', label: '雙排', desc: '目前沿用體系推演流程（保留擴充）' },
  { id: 'trio', label: '三排', desc: '目前沿用體系推演流程（保留擴充）' },
  { id: 'five', label: '五排', desc: '完整五人戰術體系推演' }
];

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

// 依據選角陣容反推最接近的版本體系
const matchCompsFromPicks = (picks, tacticsDb) => {
  if (picks.length === 0 || tacticsDb.length === 0) return [];
  return tacticsDb.map(comp => {
    let matchScore = 0;
    let matchReasons = [];
    const matchedCores = picks.filter(e => comp.core_hero_ids.includes(e.id));
    if (matchedCores.length > 0) {
      matchScore += matchedCores.length * 50;
      matchReasons.push(`核心:${matchedCores.map(p => p.name).join(',')}`);
    }
    const pickedSynergies = picks.filter(e => comp.synergy_hero_ids.includes(e.id));
    if (pickedSynergies.length > 0) {
      matchScore += pickedSynergies.length * 20;
      matchReasons.push(`連動:${pickedSynergies.map(p => p.name).join(',')}`);
    }
    return { ...comp, matchScore, matchReasons };
  }).filter(comp => comp.matchScore > 0).sort((a, b) => b.matchScore - a.matchScore);
};

export default function App() {
  const [HERO_DB, setHERO_DB] = useState([]);
  const [TACTICS_DB, setTACTICS_DB] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  // 核心流程狀態
  // init -> queue_select (排位賽) -> side_select (排位賽) -> role_select (單排) / initial_comp (非單排)
  // -> ban -> adjust_comp (非單排) -> draft (非單排) / solo_draft (單排) -> analysis
  const [phase, setPhase] = useState('init');
  const [gameMode, setGameMode] = useState('ranked'); // 'ranked' | 'tournament'
  const [queueSize, setQueueSize] = useState('solo'); // 'solo' | 'duo' | 'trio' | 'five'
  const [isFirstPick, setIsFirstPick] = useState(true);

  // 單排專屬狀態
  const [soloRole, setSoloRole] = useState(null);
  const [soloTarget, setSoloTarget] = useState('self'); // 'self' | 'ally' | 'enemy'
  const [myHeroId, setMyHeroId] = useState(null);

  // 路線篩選（單選，重複點同一個取消）
  const [roleFilter, setRoleFilter] = useState(null);

  const [selectedComp, setSelectedComp] = useState(null);
  const [adjustReason, setAdjustReason] = useState("");

  const [bannedHeroes, setBannedHeroes] = useState([]);
  const [ourPicks, setOurPicks] = useState([]);
  const [enemyPicks, setEnemyPicks] = useState([]);

  const BLUE_ORDER = [0, 1, 1, 0, 0, 1, 1, 0, 0, 1];
  const RED_ORDER  = [1, 0, 0, 1, 1, 0, 0, 1, 1, 0];

  const isSoloMode = gameMode === 'ranked' && queueSize === 'solo';
  const currentTurn = ourPicks.length + enemyPicks.length;
  const draftOrder = isFirstPick ? BLUE_ORDER : RED_ORDER;

  const toggleRoleFilter = (role) => {
    setRoleFilter(prev => (prev === role ? null : role));
  };

  const resetApp = () => {
    setPhase('init');
    setGameMode('ranked');
    setQueueSize('solo');
    setIsFirstPick(true);
    setSoloRole(null);
    setSoloTarget('self');
    setMyHeroId(null);
    setRoleFilter(null);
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

            const coreHeroIds = [];
            const synergyHeroIds = [];
            formattedHeroes.forEach(h => {
              if (textContainsHero(coreText, h.name)) {
                const isMandatory = coreText.includes(`${h.name}（必備`);
                if (isMandatory) coreHeroIds.push(h.id);
                else synergyHeroIds.push(h.id);
              }
            });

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

  const predictedEnemyComps = useMemo(() => matchCompsFromPicks(enemyPicks, TACTICS_DB), [enemyPicks, TACTICS_DB]);
  const predictedOurComps = useMemo(() => matchCompsFromPicks(ourPicks, TACTICS_DB), [ourPicks, TACTICS_DB]);

  const finalEnemyComp = predictedEnemyComps.length > 0 ? predictedEnemyComps[0] : null;
  const activeOurComp = isSoloMode ? (predictedOurComps[0] || null) : selectedComp;
  const myHero = useMemo(() => ourPicks.find(p => p.id === myHeroId) || null, [ourPicks, myHeroId]);

  // 單排該路線即時推薦評分清單（排除已被 Ban、敵方已選、我方隊友已選）
  const soloRecommendedHeroes = useMemo(() => {
    if (!soloRole || HERO_DB.length === 0) return [];
    const teammates = ourPicks.filter(p => p.id !== myHeroId);
    const teammateComps = matchCompsFromPicks(teammates, TACTICS_DB);
    const topTeammateComp = teammateComps[0] || null;

    return HERO_DB
      .filter(h =>
        h.roles.includes(soloRole) &&
        !bannedHeroes.some(b => b.id === h.id) &&
        !enemyPicks.some(e => e.id === h.id) &&
        !teammates.some(t => t.id === h.id)
      )
      .map(h => {
        let score = 0;
        let reasons = [];

        if (h.trap) score -= 2000;
        if (h.is_meta) {
          score += 300;
          reasons.push('萬金油/強勢角');
        }

        // 針對敵方已亮出的角色即時計算克制分
        enemyPicks.forEach(e => {
          const isSameLane = e.roles.includes(soloRole);
          const countersBySelf = textContainsHero(h.countersText, e.name);
          const countersByEnemyWeak = textContainsHero(e.beCountedText, h.name);
          const counteredBySelfWeak = textContainsHero(h.beCountedText, e.name);
          const counteredByEnemyStrong = textContainsHero(e.countersText, h.name);

          if (countersBySelf || countersByEnemyWeak) {
            score += isSameLane ? 240 : 160;
            reasons.push(isSameLane ? `對位壓制: ${e.name}` : `完剋: ${e.name}`);
          }
          if (counteredBySelfWeak || counteredByEnemyStrong) {
            score -= isSameLane ? 240 : 150;
            reasons.push(isSameLane ? `對位被剋: ${e.name}` : `被剋: ${e.name}`);
          }
        });

        // 若隊友已湊出體系雛形，給予體系連動加分
        if (topTeammateComp) {
          if (topTeammateComp.core_hero_ids.includes(h.id)) {
            score += 140;
            reasons.push('搭配隊友核心');
          } else if (topTeammateComp.synergy_hero_ids.includes(h.id)) {
            score += 90;
            reasons.push('搭配隊友連動');
          }
        }

        return { ...h, score, reasons };
      })
      .sort((a, b) => b.score - a.score);
  }, [HERO_DB, TACTICS_DB, soloRole, ourPicks, myHeroId, bannedHeroes, enemyPicks]);

  const handleBanComplete = () => {
    if (isSoloMode) {
      // 單排：藍方首選預設先選自己；紅方後選預設先點敵方（同時上方即時推薦自己路線）
      if (isFirstPick) {
        setSoloTarget('self');
        setRoleFilter(soloRole);
      } else {
        setSoloTarget('enemy');
        setRoleFilter(null);
      }
      setPhase('solo_draft');
      return;
    }

    const bannedCore = bannedHeroes.find(b => selectedComp?.core_hero_ids.includes(b.id));
    setRoleFilter(null);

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

  // 一般模式（雙排/三排/五排/冠軍賽）選角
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
      setRoleFilter(null);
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

  // 單排模式：直接設定「我方自己」的英雄（可從推薦列或下方清單點擊）
  const selectMySoloHero = (hero) => {
    if (enemyPicks.some(e => e.id === hero.id) || bannedHeroes.some(b => b.id === hero.id)) return;
    const alreadyInOur = ourPicks.some(p => p.id === hero.id);
    if (alreadyInOur) {
      setMyHeroId(hero.id);
      return;
    }
    if (myHeroId && ourPicks.some(p => p.id === myHeroId)) {
      setOurPicks(ourPicks.map(p => (p.id === myHeroId ? hero : p)));
      setMyHeroId(hero.id);
    } else if (ourPicks.length < 5) {
      setOurPicks([...ourPicks, hero]);
      setMyHeroId(hero.id);
    }
  };

  // 單排模式：依目前點擊目標（自己 / 隊友 / 敵方）加入英雄
  const handleSoloPick = (hero) => {
    if (soloTarget === 'self') {
      selectMySoloHero(hero);
    } else if (soloTarget === 'ally') {
      if (ourPicks.length < 5 && !ourPicks.some(p => p.id === hero.id)) {
        setOurPicks([...ourPicks, hero]);
      }
    } else {
      if (enemyPicks.length < 5 && !enemyPicks.some(e => e.id === hero.id)) {
        setEnemyPicks([...enemyPicks, hero]);
      }
    }
  };

  const removePick = (heroId, isOurSide) => {
    let newOur = [...ourPicks];
    let newEnemy = [...enemyPicks];

    if (isOurSide) {
      newOur = newOur.filter(p => p.id !== heroId);
      if (myHeroId === heroId) setMyHeroId(null);
    } else {
      newEnemy = newEnemy.filter(p => p.id !== heroId);
    }

    setOurPicks(newOur);
    setEnemyPicks(newEnemy);

    const newTurn = newOur.length + newEnemy.length;
    if (gameMode === 'tournament' && newTurn < 6 && bannedHeroes.length > 4) {
      setBannedHeroes(bannedHeroes.slice(0, 4));
    }
  };

  // 單排頁切換點擊目標時自動調整預設路線 Filter
  const switchSoloTarget = (target) => {
    setSoloTarget(target);
    if (target === 'self') setRoleFilter(soloRole);
    else setRoleFilter(null);
  };

  const maxBans = gameMode === 'tournament' ? (currentTurn >= 6 ? 8 : 4) : 10;
  const isPhase2Ban = gameMode === 'tournament' && currentTurn >= 6;
  const enemyFilledRoles = enemyPicks.map(p => p.roles[0]);

  // 共用：5 路單選 Filter 列（再點一次取消）
  const renderRoleFilterBar = () => (
    <div className="flex items-center gap-1.5 mb-2.5 shrink-0">
      {ROLE_FILTERS.map(role => {
        const active = roleFilter === role;
        return (
          <button
            key={role}
            onClick={() => toggleRoleFilter(role)}
            className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition-all border ${
              active
                ? 'bg-yellow-500 text-slate-950 border-yellow-400 shadow'
                : 'bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-700'
            }`}
          >
            {role}
          </button>
        );
      })}
    </div>
  );

  // 單排結算頁：個人對戰分析資料
  const soloMatchupAnalysis = useMemo(() => {
    if (!isSoloMode || !myHero) return null;
    const laneEnemies = enemyPicks.filter(e => soloRole && e.roles.includes(soloRole));
    const weCounter = enemyPicks.filter(e =>
      textContainsHero(myHero.countersText, e.name) || textContainsHero(e.beCountedText, myHero.name)
    );
    const theyCounter = enemyPicks.filter(e =>
      textContainsHero(myHero.beCountedText, e.name) || textContainsHero(e.countersText, myHero.name)
    );

    const enemyMagicCount = enemyPicks.filter(e => e.damage_type === '魔法').length;
    const enemyPhysCount = enemyPicks.filter(e => e.damage_type === '物理').length;
    const enemyTrueDmg = enemyPicks.filter(e => e.has_true_damage);

    const combatTips = [];
    if (laneEnemies.length > 0) {
      combatTips.push(`對位焦點：敵方 ${laneEnemies.map(e => e.name).join('、')} 與你同為 ${soloRole} 路線，對線換血前留意其技能冷卻與打野動向。`);
    }
    if (weCounter.length > 0) {
      combatTips.push(`主動優勢：你對【${weCounter.map(e => e.name).join('、')}】具克制優勢，可積極搶線權或針對該點開戰。`);
    }
    if (theyCounter.length > 0) {
      combatTips.push(`防範威脅：敵方【${theyCounter.map(e => e.name).join('、')}】克制你，團戰避免先手吃招，必要時提早出防禦／保命裝。`);
    }
    if (enemyMagicCount >= 2) {
      combatTips.push(`魔防提醒：敵方魔法傷害偏高（${enemyMagicCount} 位法傷），中後期視進場壓力補魔防裝（如仙靈吊墜／德魯伊）。`);
    }
    if (enemyPhysCount >= 3) {
      combatTips.push(`物防提醒：敵方以物理輸出為主（${enemyPhysCount} 位物傷），物防裝性價比極高。`);
    }
    if (enemyTrueDmg.length > 0) {
      combatTips.push(`真傷反制：敵方含真傷角【${enemyTrueDmg.map(e => e.name).join('、')}】，拉打與血量／保命裝比純堆雙防更有效。`);
    }
    if (combatTips.length === 0) {
      combatTips.push("目前雙方為常規對線節奏，優先穩住兵線發育並配合隊友搶奪凱撒／魔龍物件。");
    }

    return { laneEnemies, weCounter, theyCounter, combatTips };
  }, [isSoloMode, myHero, enemyPicks, soloRole]);

  // 整體陣容結構提醒（雙方皆有選角時顯示）
  const teamBalanceWarnings = useMemo(() => {
    const tips = [];
    if (ourPicks.length >= 3) {
      const ourMagic = ourPicks.filter(p => p.damage_type === '魔法' || p.damage_type === '混傷').length;
      const ourPhys = ourPicks.filter(p => p.damage_type === '物理' || p.damage_type === '混傷').length;
      const ourTrue = ourPicks.filter(p => p.has_true_damage).length;
      if (ourMagic === 0) tips.push("我方目前缺乏魔法傷害，敵方堆物防會大幅降低我方團戰輸出，需提早出破陣／王者等穿透裝。");
      if (ourPhys === 0) tips.push("我方偏重魔法傷害，推塔與打物件速度較慢，團戰勝出後要集中資源推兵線。");
      if (ourTrue === 0 && enemyPicks.some(e => e.roles.includes('凱撒') || e.roles.includes('輔助'))) {
        tips.push("我方無真傷角，面對敵方前排坦克時射手／法師需留意切坦裝（天叢雲／混沌法杖）。");
      }
    }
    return tips;
  }, [ourPicks, enemyPicks]);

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

      {/* ================= 階段一：模式選擇 ================= */}
      {phase === 'init' && (
        <div className="text-center pt-10">
          <h1 className="text-2xl font-bold mb-2 tracking-wider">傳說對決 BP 決策系統</h1>
          <p className="text-xs text-slate-400 mb-8">已同步 {HERO_DB.length} 位英雄 / {TACTICS_DB.length} 套版本體系</p>

          <div className="bg-slate-800/80 p-5 rounded-2xl mb-6 border border-slate-700 shadow-lg">
            <h2 className="text-lg font-bold text-blue-400 mb-2">排位賽模式 (10 Ban)</h2>
            <p className="text-xs text-slate-400 mb-4">先選擇單排／雙排／三排／五排，再決定藍紅方</p>
            <button
              onClick={() => { setGameMode('ranked'); setPhase('queue_select'); }}
              className="w-full bg-blue-600 hover:bg-blue-500 active:scale-95 p-4 rounded-xl font-bold text-base transition-all shadow"
            >
              進入排位賽 BP
            </button>
          </div>

          <div className="bg-slate-800/80 p-5 rounded-2xl border border-slate-700 shadow-lg relative overflow-hidden">
            <div className="absolute top-0 right-0 bg-yellow-500 text-slate-900 text-[10px] font-bold px-2 py-1 rounded-bl-lg">賽事</div>
            <h2 className="text-lg font-bold text-yellow-400 mb-4 border-b border-slate-600 pb-2">冠軍賽模式 (8 Ban 分段)</h2>
            <div className="flex gap-4">
              <button onClick={() => { setGameMode('tournament'); setQueueSize('five'); setIsFirstPick(true); setPhase('initial_comp'); }} className="flex-1 bg-blue-600 hover:bg-blue-500 active:scale-95 p-4 rounded-xl font-bold transition-all">藍方首選</button>
              <button onClick={() => { setGameMode('tournament'); setQueueSize('five'); setIsFirstPick(false); setPhase('initial_comp'); }} className="flex-1 bg-red-600 hover:bg-red-500 active:scale-95 p-4 rounded-xl font-bold transition-all">紅方後選</button>
            </div>
          </div>
        </div>
      )}

      {/* ================= 排位賽 Step 1：組隊人數選擇 ================= */}
      {phase === 'queue_select' && (
        <div className="flex flex-col pt-6">
          <button onClick={() => setPhase('init')} className="self-start text-xs text-slate-400 hover:text-white flex items-center gap-1 mb-6">
            <ArrowLeft size={14} /> 返回模式選擇
          </button>
          <div className="text-center mb-6">
            <div className="inline-block bg-blue-950/60 text-blue-300 text-xs px-3 py-1 rounded-full mb-2 border border-blue-500/30">⚔️ 排位賽模式 (10 Ban)</div>
            <h2 className="text-xl font-bold text-yellow-400">Step 1: 選擇排位組隊人數</h2>
          </div>

          <div className="space-y-3">
            {QUEUE_OPTIONS.map(q => (
              <button
                key={q.id}
                onClick={() => { setQueueSize(q.id); setPhase('side_select'); }}
                className={`w-full p-4 rounded-xl border text-left transition-all active:scale-98 ${
                  q.id === 'solo'
                    ? 'bg-blue-950/50 border-blue-500/60 hover:border-blue-400'
                    : 'bg-slate-800 border-slate-700 hover:border-slate-500'
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold text-lg">{q.label}</span>
                  {q.id === 'solo' && <span className="text-[10px] bg-blue-600 text-white px-2 py-0.5 rounded-full">專屬介面</span>}
                </div>
                <div className="text-xs text-slate-400">{q.desc}</div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ================= 排位賽 Step 2：藍方首選 / 紅方後選 ================= */}
      {phase === 'side_select' && (
        <div className="flex flex-col pt-6">
          <button onClick={() => setPhase('queue_select')} className="self-start text-xs text-slate-400 hover:text-white flex items-center gap-1 mb-6">
            <ArrowLeft size={14} /> 返回人數選擇
          </button>
          <div className="text-center mb-8">
            <div className="inline-block bg-slate-800 text-slate-300 text-xs px-3 py-1 rounded-full mb-2 border border-slate-600">
              排位賽・{QUEUE_OPTIONS.find(q => q.id === queueSize)?.label}
            </div>
            <h2 className="text-xl font-bold text-yellow-400">Step 2: 選擇選角順序</h2>
          </div>

          <div className="space-y-4">
            <button
              onClick={() => {
                setIsFirstPick(true);
                setPhase(queueSize === 'solo' ? 'role_select' : 'initial_comp');
              }}
              className="w-full bg-blue-600 hover:bg-blue-500 active:scale-95 transition-all p-5 rounded-xl font-bold text-lg shadow-lg"
            >
              藍方首選（先亮牌）
            </button>
            <button
              onClick={() => {
                setIsFirstPick(false);
                setPhase(queueSize === 'solo' ? 'role_select' : 'initial_comp');
              }}
              className="w-full bg-red-600 hover:bg-red-500 active:scale-95 transition-all p-5 rounded-xl font-bold text-lg shadow-lg"
            >
              紅方後選（敵方先亮牌）
            </button>
          </div>
        </div>
      )}

      {/* ================= 單排 Step 3：選擇被分配的路線 ================= */}
      {phase === 'role_select' && (
        <div className="flex flex-col pt-6">
          <button onClick={() => setPhase('side_select')} className="self-start text-xs text-slate-400 hover:text-white flex items-center gap-1 mb-6">
            <ArrowLeft size={14} /> 返回藍紅方選擇
          </button>
          <div className="text-center mb-6">
            <div className="inline-block bg-slate-800 text-slate-300 text-xs px-3 py-1 rounded-full mb-2 border border-slate-600">
              單排・{isFirstPick ? '藍方首選' : '紅方後選'}
            </div>
            <h2 className="text-xl font-bold text-yellow-400 mb-1">Step 3: 選擇你被分配的路線</h2>
            <p className="text-xs text-slate-400">單排免選體系，後續將以這條路線為主進行即時推薦</p>
          </div>

          <div className="grid grid-cols-1 gap-3">
            {ROLE_FILTERS.map(role => (
              <button
                key={role}
                onClick={() => {
                  setSoloRole(role);
                  setRoleFilter(null);
                  setPhase('ban');
                }}
                className="w-full bg-slate-800 hover:bg-blue-950/60 hover:border-blue-500 active:scale-98 p-4 rounded-xl border border-slate-700 font-bold text-lg flex justify-between items-center transition-all"
              >
                <span>{role}</span>
                <span className="text-xs font-normal text-slate-400">
                  {HERO_DB.filter(h => h.roles.includes(role)).length} 位英雄
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ================= 非單排：初始陣容選擇 ================= */}
      {phase === 'initial_comp' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-4 shrink-0">
            <div className="inline-block bg-slate-800 text-slate-300 text-xs px-3 py-1 rounded-full mb-2 border border-slate-600">
              {gameMode === 'tournament'
                ? '🏆 冠軍賽模式 (8 Ban 分段)'
                : `⚔️ 排位賽・${QUEUE_OPTIONS.find(q => q.id === queueSize)?.label} (10 Ban)`}
            </div>
            <h2 className="font-bold text-xl text-yellow-400 tracking-wide">選擇初始戰術體系</h2>
          </div>
          <div className="space-y-3 overflow-y-auto flex-1 pb-4">
            {TACTICS_DB.map(comp => (
              <button key={comp.comp_id} onClick={() => { setSelectedComp(comp); setRoleFilter(null); setPhase('ban'); }} className="w-full bg-slate-800 p-4 rounded-xl border border-slate-700 hover:border-blue-500 text-left transition-all active:scale-98">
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

      {/* ================= 階段：智慧 Ban 角 ================= */}
      {phase === 'ban' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-3 shrink-0">
            <h2 className="font-bold text-xl text-red-400 tracking-wide mb-1">
              {gameMode === 'tournament'
                ? (currentTurn >= 6 ? "第二階段禁用 (Phase 2)" : "第一階段禁用 (Phase 1)")
                : "禁用英雄 (10 Ban 盲禁)"}
            </h2>
            <p className="text-xs text-slate-400">
              {gameMode === 'tournament'
                ? (currentTurn >= 6
                  ? `順序：紅 → 藍 → 紅 → 藍 (${bannedHeroes.length} / ${maxBans})`
                  : `順序：藍 → 紅 → 藍 → 紅 (${bannedHeroes.length} / ${maxBans})`)
                : `雙方同時禁用 (${bannedHeroes.length} / ${maxBans})，若重複禁角可少於 10 隻`}
            </p>
            <div className="mt-2 bg-slate-800/80 p-2 rounded-lg text-xs text-left border border-slate-700 flex justify-between items-center">
              {isSoloMode ? (
                <span><span className="text-yellow-400 font-bold">🎯 單排分配路線：</span>{soloRole}（{isFirstPick ? '藍方首選' : '紅方後選'}）</span>
              ) : (
                <span><span className="text-yellow-400 font-bold">🎯 我方陣容：</span>{selectedComp?.comp_name}</span>
              )}
            </div>
          </div>

          {bannedHeroes.length > 0 && (
            <div className="flex gap-1 mb-2 shrink-0 overflow-x-auto text-[10px] items-center bg-slate-950/60 p-1.5 rounded-lg border border-red-900/30">
              <span className="text-red-400 font-bold shrink-0">已禁:</span>
              {bannedHeroes.map(b => (
                <button
                  key={b.id}
                  onClick={() => setBannedHeroes(bannedHeroes.filter(x => x.id !== b.id))}
                  className="bg-red-950/80 text-red-200 px-1.5 py-0.5 rounded border border-red-800/60 shrink-0"
                >
                  {b.name} ✕
                </button>
              ))}
            </div>
          )}

          {/* 路線 Filter 列 */}
          {renderRoleFilterBar()}

          <div className="grid grid-cols-3 gap-2 overflow-y-auto pr-1 flex-1 pb-4">
            {[...HERO_DB]
              .filter(h => !ourPicks.some(p => p.id === h.id) && !enemyPicks.some(e => e.id === h.id))
              .filter(h => !roleFilter || h.roles.includes(roleFilter))
              .sort((a, b) => {
                const aIsEnemyFilled = isPhase2Ban && a.roles.every(r => enemyFilledRoles.includes(r));
                const bIsEnemyFilled = isPhase2Ban && b.roles.every(r => enemyFilledRoles.includes(r));
                if (aIsEnemyFilled !== bIsEnemyFilled) return aIsEnemyFilled ? 1 : -1;

                if (!isSoloMode) {
                  const aMust = selectedComp?.must_ban.includes(a.id) ? 1 : 0;
                  const bMust = selectedComp?.must_ban.includes(b.id) ? 1 : 0;
                  if (aMust !== bMust) return bMust - aMust;

                  const aSys = (selectedComp?.core_hero_ids.includes(a.id) || selectedComp?.synergy_hero_ids.includes(a.id)) ? 1 : 0;
                  const bSys = (selectedComp?.core_hero_ids.includes(b.id) || selectedComp?.synergy_hero_ids.includes(b.id)) ? 1 : 0;
                  if (aSys !== bSys) return aSys - bSys;
                }

                return (b.is_meta ? 1 : 0) - (a.is_meta ? 1 : 0);
              })
              .map(h => {
                const isBanned = bannedHeroes.find(b => b.id === h.id);
                const isMustBan = !isSoloMode && selectedComp?.must_ban.includes(h.id);
                const isOurSystem = !isSoloMode && (selectedComp?.core_hero_ids.includes(h.id) || selectedComp?.synergy_hero_ids.includes(h.id));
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
                    className={`relative p-2 rounded-lg text-center transition-all border flex flex-col justify-center min-h-[58px] ${
                      isBanned ? 'bg-red-950/80 border-red-500 text-red-400 scale-95 opacity-25 grayscale' : `bg-slate-800 text-slate-200 hover:bg-slate-700 ${borderColor} ${visualClass}`
                    }`}
                  >
                    <span className="font-bold text-sm">{h.name}</span>
                    <span className="text-[9px] text-slate-400">{h.roles.join('/')}</span>
                    {!isBanned && badge && !isEnemyFilled && (
                      <span className={`absolute -top-2 -right-2 text-[9px] px-1.5 py-0.5 rounded-full text-white ${isMustBan ? 'bg-red-600' : 'bg-amber-600'}`}>{badge}</span>
                    )}
                  </button>
                );
              })}
          </div>

          <button onClick={handleBanComplete} className="w-full bg-red-600 hover:bg-red-500 active:scale-95 transition-all p-4 rounded-xl font-bold text-lg shadow-lg shrink-0 mt-2">
            {isSoloMode ? '完成 Ban 角，進入單排選角' : '完成 Ban 角並檢驗陣容'}
          </button>
        </div>
      )}

      {/* ================= 單排專屬：同頁即時選角與敵方點選 ================= */}
      {phase === 'solo_draft' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          {/* 頂部禁用列 */}
          {bannedHeroes.length > 0 && (
            <div className="flex gap-1.5 mb-2 shrink-0 overflow-x-auto text-[10px] items-center bg-slate-950/50 p-1.5 rounded-lg border border-red-900/30">
              <span className="text-red-500 font-bold ml-1 shrink-0">禁用:</span>
              <div className="flex gap-1 whitespace-nowrap">
                {bannedHeroes.map(b => <span key={b.id} className="bg-red-950/80 text-slate-400 px-1.5 py-0.5 rounded border border-red-900/40">{b.name}</span>)}
              </div>
            </div>
          )}

          {/* 雙方已選陣容（隨時點擊移除） */}
          <div className="flex gap-2 mb-2.5 shrink-0 items-start">
            <div className="flex-1 bg-blue-950/30 border border-blue-500/20 rounded-lg p-2 min-h-[68px]">
              <h3 className="text-[11px] font-bold text-blue-400 mb-1.5 border-b border-blue-500/20 pb-1 flex justify-between">
                <span>我方 ({soloRole})</span><span>{ourPicks.length}/5</span>
              </h3>
              <div className="flex flex-wrap gap-1">
                {ourPicks.length === 0 ? <span className="text-[10px] text-slate-500">尚未選擇</span> :
                  ourPicks.map(p => {
                    const isSelf = p.id === myHeroId;
                    return (
                      <button
                        key={p.id}
                        onClick={() => removePick(p.id, true)}
                        className={`text-[11px] px-1.5 py-0.5 rounded border transition-colors flex items-center gap-1 ${
                          isSelf
                            ? 'bg-yellow-500/20 text-yellow-200 border-yellow-400 font-bold hover:bg-red-900/80 hover:border-red-500'
                            : 'bg-blue-900/60 text-blue-100 border-blue-700/50 hover:bg-red-900/80 hover:border-red-500'
                        }`}
                      >
                        {isSelf && <span className="text-[9px] bg-yellow-500 text-slate-950 px-1 rounded">我</span>}
                        {p.name} <span className="text-[9px] opacity-70">✕</span>
                      </button>
                    );
                  })
                }
              </div>
            </div>

            <div className="flex-1 bg-red-950/20 border border-red-500/20 rounded-lg p-2 min-h-[68px]">
              <h3 className="text-[11px] font-bold text-red-400 mb-1.5 border-b border-red-500/20 pb-1 flex justify-between">
                <span>敵方陣容</span><span>{enemyPicks.length}/5</span>
              </h3>
              <div className="flex flex-wrap gap-1">
                {enemyPicks.length === 0 ? <span className="text-[10px] text-slate-500">可點選敵方亮牌</span> :
                  enemyPicks.map(p => (
                    <button
                      key={p.id}
                      onClick={() => removePick(p.id, false)}
                      className="text-[11px] bg-red-900/50 text-red-100 px-1.5 py-0.5 rounded border border-red-800/50 hover:bg-red-700 transition-colors flex items-center gap-1"
                    >
                      {p.name} <span className="text-[9px] opacity-70">✕</span>
                    </button>
                  ))
                }
              </div>
              {predictedEnemyComps.length > 0 && (
                <div className="mt-1.5 pt-1 border-t border-red-900/40 text-[10px] text-red-300 truncate">
                  ⚠️ 敵體系：{predictedEnemyComps[0].comp_name}
                </div>
              )}
            </div>
          </div>

          {/* 單排即時推薦條：只要點敵方亮牌，這裡立刻更新針對該路線的推薦角 */}
          <div className="bg-slate-800/80 border border-yellow-500/30 rounded-xl p-2.5 mb-2.5 shrink-0">
            <div className="flex justify-between items-center mb-1.5">
              <span className="text-[11px] font-bold text-yellow-400">
                💡 {soloRole} 即時推薦 {enemyPicks.length > 0 ? '（已依敵方亮牌計算）' : '（版本強勢優先）'}
              </span>
              <span className="text-[10px] text-slate-400">點擊直接鎖角</span>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {soloRecommendedHeroes.slice(0, 4).map(h => {
                const isPickedByMe = myHeroId === h.id;
                return (
                  <button
                    key={h.id}
                    onClick={() => selectMySoloHero(h)}
                    className={`p-1.5 rounded-lg border text-center transition-all active:scale-95 ${
                      isPickedByMe
                        ? 'bg-yellow-500/25 border-yellow-400 text-yellow-200'
                        : 'bg-slate-900/80 border-slate-700 hover:border-blue-400 text-slate-100'
                    }`}
                  >
                    <div className="font-bold text-xs truncate">{h.name}</div>
                    <div className="text-[9px] text-amber-300 truncate">
                      {h.reasons[0] || (h.is_meta ? '強勢角' : soloRole)}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 同頁切換目前要點選的陣營對象 */}
          <div className="grid grid-cols-3 gap-1.5 mb-2 shrink-0">
            <button
              onClick={() => switchSoloTarget('self')}
              className={`py-2 rounded-lg text-xs font-bold border transition-all ${
                soloTarget === 'self'
                  ? 'bg-blue-600 border-blue-400 text-white shadow'
                  : 'bg-slate-800/70 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
            >
              🎯 選我方自己
            </button>
            <button
              onClick={() => switchSoloTarget('ally')}
              className={`py-2 rounded-lg text-xs font-bold border transition-all ${
                soloTarget === 'ally'
                  ? 'bg-sky-600 border-sky-400 text-white shadow'
                  : 'bg-slate-800/70 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
            >
              🔵 點我方隊友
            </button>
            <button
              onClick={() => switchSoloTarget('enemy')}
              className={`py-2 rounded-lg text-xs font-bold border transition-all ${
                soloTarget === 'enemy'
                  ? 'bg-red-600 border-red-400 text-white shadow'
                  : 'bg-slate-800/70 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
            >
              🔴 點敵方英雄
            </button>
          </div>

          {/* 5 路單選 Filter 列 */}
          {renderRoleFilterBar()}

          {/* 英雄選擇清單 */}
          <div className="grid grid-cols-2 gap-2.5 overflow-y-auto pr-1 flex-1 pb-3">
            {HERO_DB
              .filter(h => !bannedHeroes.some(b => b.id === h.id))
              .filter(h => {
                // 允許更換「我方自己」時仍看到非己選的其他英雄，已選的敵方/隊友則隱藏
                if (enemyPicks.some(e => e.id === h.id)) return false;
                if (ourPicks.some(p => p.id === h.id)) return false;
                return true;
              })
              .filter(h => !roleFilter || h.roles.includes(roleFilter))
              .map(h => {
                let score = 0;
                let reasons = [];

                if (soloTarget === 'self') {
                  const rec = soloRecommendedHeroes.find(r => r.id === h.id);
                  if (rec) {
                    score = rec.score;
                    reasons = rec.reasons;
                  } else {
                    if (h.trap) score -= 2000;
                    if (h.is_meta) { score += 150; reasons.push('萬金油/強勢角'); }
                    if (soloRole && !h.roles.includes(soloRole)) {
                      score -= 300;
                      reasons.push(`非常規${soloRole}`);
                    }
                  }
                } else {
                  const targetTeam = soloTarget === 'ally' ? ourPicks : enemyPicks;
                  const filled = targetTeam.map(p => p.roles[0]);
                  if (h.is_meta) score += 100;
                  if (h.roles.every(r => filled.includes(r)) && targetTeam.length > 0) {
                    score -= 500;
                    reasons.push('路線重疊');
                  }
                  // 點敵方時，順便提示該敵方與「我方自己」的克制關係
                  if (soloTarget === 'enemy' && myHero) {
                    if (textContainsHero(myHero.countersText, h.name) || textContainsHero(h.beCountedText, myHero.name)) {
                      reasons.push(`我方完剋`);
                    }
                    if (textContainsHero(myHero.beCountedText, h.name) || textContainsHero(h.countersText, myHero.name)) {
                      reasons.push(`威脅我方`);
                    }
                  }
                }

                return { ...h, score, reasons };
              })
              .sort((a, b) => b.score - a.score)
              .map(h => (
                <button
                  key={h.id}
                  onClick={() => handleSoloPick(h)}
                  className={`p-3 rounded-xl text-left shadow transition-all duration-150 active:scale-95 border flex flex-col justify-between ${
                    soloTarget === 'self' && h.score >= 300
                      ? 'bg-blue-950/70 border-blue-500 text-blue-100'
                      : soloTarget === 'self' && h.score > 100
                      ? 'bg-amber-950/60 border-amber-600/80 text-amber-100'
                      : h.score < 0
                      ? 'bg-slate-900/40 border-slate-800/40 text-slate-500 opacity-60'
                      : 'bg-slate-800/80 border-slate-700/60'
                  }`}
                >
                  <div className="flex justify-between items-center mb-1">
                    <span className="font-bold text-base">{h.name}</span>
                    <span className="text-[10px] opacity-60 bg-black/30 px-1.5 py-0.5 rounded">{h.roles.join('/')}</span>
                  </div>
                  <div className="flex flex-wrap gap-1 mb-1.5">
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
                  <div className="min-h-[16px] flex flex-wrap gap-1 mt-auto">
                    {h.reasons.length > 0 ? h.reasons.map((r, idx) => (
                      <span key={idx} className={`text-[9px] font-medium px-1.5 py-0.5 rounded border ${
                        r.includes('重疊') || r.includes('被剋') || r.includes('威脅') || r.includes('非常規')
                          ? 'bg-red-900/30 text-red-400 border-red-900/50'
                          : r.includes('萬金油')
                          ? 'bg-purple-900/50 text-purple-300 border-purple-500/40'
                          : 'bg-black/40 text-yellow-400 border-yellow-500/20'
                      }`}>{r}</span>
                    )) : <span className="text-[9px] text-slate-500 italic">點擊加入{soloTarget === 'self' ? '自己' : soloTarget === 'ally' ? '隊友' : '敵方'}</span>}
                  </div>
                </button>
              ))}
          </div>

          <button
            onClick={() => setPhase('analysis')}
            disabled={!myHero && ourPicks.length === 0 && enemyPicks.length === 0}
            className="w-full bg-green-600 hover:bg-green-500 disabled:bg-slate-700 disabled:text-slate-400 active:scale-95 transition-all p-3.5 rounded-xl font-bold text-base shadow-lg shrink-0 mt-2"
          >
            進入對線與整體陣容戰略分析
          </button>
        </div>
      )}

      {/* ================= 非單排：動態轉陣 (Adjust Comp) ================= */}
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
                <button key={comp.comp_id} onClick={() => { setSelectedComp(comp); setRoleFilter(null); setPhase('draft'); }} className={`w-full p-4 rounded-xl border text-left transition-all active:scale-98 ${comp.score > 0 ? 'bg-blue-950/40 border-blue-500/50' : 'bg-slate-800 border-slate-700'}`}>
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
          <button onClick={() => { setRoleFilter(null); setPhase('draft'); }} className="w-full bg-slate-700 hover:bg-slate-600 p-4 rounded-xl font-bold text-sm mt-2 shrink-0">堅持原陣容 (不更改)</button>
        </div>
      )}

      {/* ================= 非單排：Draft 選角 ================= */}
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

          <div className="flex justify-between items-center mb-2.5 bg-slate-800/40 p-2 rounded-lg border border-slate-800 text-xs text-slate-400 shrink-0 gap-2">
            <div className="truncate">核心體系: <span className="text-yellow-400 font-bold">{selectedComp ? selectedComp.comp_name : "尚未指定"}</span></div>
            <div className="shrink-0">進度: <span className="text-white font-mono">{currentTurn + 1}</span> / 10 手</div>
          </div>

          <h2 className={`text-center mb-2.5 font-bold text-lg tracking-wide px-4 py-2 rounded-xl bg-slate-950/40 border shrink-0 ${draftOrder[currentTurn] === 0 ? "text-blue-400 border-blue-500/20" : "text-red-400 border-red-500/20"}`}>
            {draftOrder[currentTurn] === 0 ? "🔵 輪到我方選擇" : "🔴 輪到敵方選擇"}
          </h2>

          <div className="flex gap-2 mb-3 shrink-0 items-start">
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

          {/* 5 路單選 Filter 列（我方與敵方選角皆可使用） */}
          {renderRoleFilterBar()}

          <div className="grid grid-cols-2 gap-3 overflow-y-auto pr-1 flex-1 pb-4">
            {HERO_DB
              .filter(h => !ourPicks.find(p => p.id === h.id) && !enemyPicks.find(e => e.id === h.id) && !bannedHeroes.find(b => b.id === h.id))
              .filter(h => !roleFilter || h.roles.includes(roleFilter))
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
                    <span className="text-[10px] opacity-60 bg-black/30 px-1.5 py-0.5 rounded">{h.roles.join('/')}</span>
                  </div>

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

      {/* ================= 階段：分析結算 ================= */}
      {phase === 'analysis' && (
        <div className="text-center pt-4 pb-10 flex flex-col h-full">
          <div className="flex items-center justify-between mb-4 shrink-0">
            {isSoloMode ? (
              <button
                onClick={() => setPhase('solo_draft')}
                className="text-xs text-slate-300 hover:text-white bg-slate-800 px-3 py-1.5 rounded-lg border border-slate-700 flex items-center gap-1"
              >
                <ArrowLeft size={14} /> 返回補點英雄
              </button>
            ) : <div />}
            <span className="text-xs text-slate-400">
              {isSoloMode ? `單排・${soloRole}` : gameMode === 'tournament' ? '冠軍賽模式' : '排位賽模式'}
            </span>
          </div>

          <h2 className="text-2xl font-bold text-green-400 mb-5 tracking-wide shrink-0">⚔️ BP 推演完成 ⚔️</h2>

          {/* 雙方陣容總覽 */}
          <div className="flex flex-col gap-4 mb-6 text-left shrink-0">
            <div className="bg-blue-950/30 border border-blue-500/20 p-4 rounded-xl shadow-inner">
              <h3 className="font-bold text-blue-400 border-b border-blue-500/20 pb-2 mb-3 text-base flex items-center justify-between gap-2">
                <span>我方陣容</span>
                {activeOurComp && <span className="text-xs bg-blue-900/50 text-yellow-400 px-2.5 py-1 rounded border border-blue-700/50">{activeOurComp.comp_name}</span>}
              </h3>
              <div className="flex flex-wrap gap-2 mb-3">
                {ourPicks.length === 0 ? <span className="text-xs text-slate-500">未點選我方英雄</span> : ourPicks.map((p, i) => (
                  <div key={i} className={`text-sm px-2.5 py-1.5 rounded border flex items-center gap-1.5 ${
                    p.id === myHeroId ? 'bg-yellow-500/15 border-yellow-400 text-yellow-200' : 'bg-slate-900/50 border-slate-800'
                  }`}>
                    {p.id === myHeroId && <span className="text-[9px] bg-yellow-500 text-slate-950 font-bold px-1 rounded">我</span>}
                    <span className="font-bold">{p.name}</span>
                    <span className="text-[10px] text-blue-400">{p.roles[0]}</span>
                    {p.has_true_damage && <span className="text-[9px] bg-white/15 px-1 rounded">真傷</span>}
                  </div>
                ))}
              </div>
              {ourPicks.length > 0 && (
                <div className="text-[11px] text-slate-300 bg-slate-900/40 px-2.5 py-1.5 rounded">
                  傷害組成：物理 {ourPicks.filter(p => p.damage_type === '物理').length} ／ 魔法 {ourPicks.filter(p => p.damage_type === '魔法').length} ／ 混傷 {ourPicks.filter(p => p.damage_type === '混傷').length} ｜ 真傷角：{ourPicks.filter(p => p.has_true_damage).length} 隻
                </div>
              )}
            </div>

            <div className="bg-red-950/20 border border-red-500/10 p-4 rounded-xl shadow-inner">
              <h3 className="font-bold text-red-400 border-b border-red-500/10 pb-2 mb-3 text-base flex items-center justify-between gap-2">
                <span>敵方陣容</span>
                {finalEnemyComp ? <span className="text-xs bg-red-900/40 text-yellow-400 px-2.5 py-1 rounded border border-red-800/50">{finalEnemyComp.comp_name}</span> : <span className="text-xs bg-slate-800 text-slate-400 px-2.5 py-1 rounded border border-slate-700">未知體系</span>}
              </h3>
              <div className="flex flex-wrap gap-2 mb-3">
                {enemyPicks.length === 0 ? <span className="text-xs text-slate-500">未點選敵方英雄</span> : enemyPicks.map((p, i) => (
                  <div key={i} className="text-sm bg-slate-900/50 px-2.5 py-1.5 rounded border border-slate-800 flex items-center gap-1.5">
                    <span className="font-bold">{p.name}</span>
                    <span className="text-[10px] text-red-400">{p.roles[0]}</span>
                    {p.has_true_damage && <span className="text-[9px] bg-white/15 px-1 rounded">真傷</span>}
                  </div>
                ))}
              </div>
              {enemyPicks.length > 0 && (
                <div className="text-[11px] text-slate-300 bg-slate-900/40 px-2.5 py-1.5 rounded">
                  敵方傷害：物理 {enemyPicks.filter(p => p.damage_type === '物理').length} ／ 魔法 {enemyPicks.filter(p => p.damage_type === '魔法').length} ／ 混傷 {enemyPicks.filter(p => p.damage_type === '混傷').length} ｜ 真傷角：{enemyPicks.filter(p => p.has_true_damage).length} 隻
                </div>
              )}
            </div>
          </div>

          {/* 單排專屬：個人對線與交戰指南 */}
          {isSoloMode && myHero && soloMatchupAnalysis && (
            <div className="bg-blue-950/30 border border-blue-400/40 p-4 rounded-xl text-left mb-6 shadow-lg">
              <h3 className="text-base font-bold text-blue-300 mb-3 flex items-center justify-between">
                <span>🎯 個人交戰指南：{myHero.name} ({soloRole})</span>
                <span className="text-[10px] bg-blue-900/70 px-2 py-0.5 rounded">{myHero.damage_type}{myHero.has_true_damage ? '・含真傷' : ''}</span>
              </h3>

              <div className="space-y-2 text-xs leading-relaxed mb-3">
                {soloMatchupAnalysis.combatTips.map((tip, idx) => (
                  <div key={idx} className="bg-slate-900/60 p-2.5 rounded-lg border border-slate-800 text-slate-200">
                    • {tip}
                  </div>
                ))}
              </div>

              {(myHero.countersText || myHero.beCountedText) && (
                <div className="bg-slate-900/50 p-3 rounded-lg border border-slate-700/80 text-xs space-y-2">
                  {myHero.countersText && (
                    <div className="text-green-300"><span className="font-bold">✅ {myHero.name} 優勢對象：</span>{myHero.countersText}</div>
                  )}
                  {myHero.beCountedText && (
                    <div className="text-red-300"><span className="font-bold">⚠️ {myHero.name} 懼怕對象：</span>{myHero.beCountedText}</div>
                  )}
                </div>
              )}

              {soloMatchupAnalysis.laneEnemies.length > 0 && (
                <div className="mt-3 bg-red-950/30 p-3 rounded-lg border border-red-800/40 text-xs space-y-1.5">
                  <div className="font-bold text-red-300">🔍 對位敵方弱點情資：</div>
                  {soloMatchupAnalysis.laneEnemies.map(e => (
                    <div key={e.id} className="text-slate-200">
                      <span className="font-bold text-red-200">{e.name}：</span>
                      {e.beCountedText ? `懼怕 ${e.beCountedText}` : '暫無特定弱點資料'}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 教練賽前整體陣容分析面板 */}
          <div className="bg-slate-800/60 border border-yellow-500/30 p-4 rounded-xl text-left mb-8 shadow-lg">
            <h3 className="text-lg font-bold text-yellow-400 mb-4 flex items-center gap-2">
              <BookOpen size={20} /> 整體陣容戰略分析
            </h3>

            {teamBalanceWarnings.length > 0 && (
              <div className="mb-4 bg-amber-950/40 border border-amber-500/30 p-3 rounded-lg text-xs space-y-1.5 text-amber-200">
                <div className="font-bold text-amber-400">⚡ 整體傷害與陣容結構建議：</div>
                {teamBalanceWarnings.map((w, i) => <div key={i}>• {w}</div>)}
              </div>
            )}

            {/* Part 1: 雙方陣容優劣勢 */}
            <div className="mb-5">
              <h4 className="text-sm font-bold text-slate-300 border-b border-slate-600 pb-1 mb-3">1. 雙方體系優劣勢</h4>
              <div className="flex flex-col gap-3">
                <div className="bg-blue-900/20 p-3 rounded-lg border border-blue-800/30 text-xs whitespace-pre-line leading-relaxed">
                  <span className="font-bold text-blue-400 block mb-1.5">
                    【我方】{activeOurComp ? activeOurComp.comp_name : '常規混搭陣容（未明顯偏向單一體系）'}
                  </span>
                  {activeOurComp?.peak_phase && <div className="text-blue-200 mb-2"><span className="font-bold">⏱️ 強勢期：</span>{activeOurComp.peak_phase}</div>}
                  {activeOurComp?.advantage_comp && <div className="text-green-300 mb-2"><span className="font-bold block">✅ 優勢：</span>{activeOurComp.advantage_comp}</div>}
                  {activeOurComp?.disadvantage_comp && <div className="text-red-300"><span className="font-bold block">⚠️ 劣勢：</span>{activeOurComp.disadvantage_comp}</div>}
                </div>

                <div className="bg-red-900/20 p-3 rounded-lg border border-red-800/30 text-xs whitespace-pre-line leading-relaxed">
                  <span className="font-bold text-red-400 block mb-1.5">
                    【敵方】{finalEnemyComp ? finalEnemyComp.comp_name : '常規混搭陣容（未明顯偏向單一體系）'}
                  </span>
                  {finalEnemyComp?.peak_phase && <div className="text-red-200 mb-2"><span className="font-bold">⏱️ 強勢期：</span>{finalEnemyComp.peak_phase}</div>}
                  {finalEnemyComp?.advantage_comp && <div className="text-green-300 mb-2"><span className="font-bold block">✅ 優勢：</span>{finalEnemyComp.advantage_comp}</div>}
                  {finalEnemyComp?.disadvantage_comp && <div className="text-red-300"><span className="font-bold block">⚠️ 劣勢：</span>{finalEnemyComp.disadvantage_comp}</div>}
                </div>
              </div>
            </div>

            {/* Part 2: 注意事項與前中後期營運指南 */}
            {activeOurComp && (activeOurComp.precautions || activeOurComp.early_mid_late_guide) && (
              <div>
                <h4 className="text-sm font-bold text-slate-300 border-b border-slate-600 pb-1 mb-3">2. 實戰注意事項與營運節奏</h4>
                <div className="bg-slate-900/50 p-3 rounded-lg border border-slate-700 text-xs leading-relaxed whitespace-pre-line space-y-3">
                  {activeOurComp.precautions && (
                    <div>
                      <span className="font-bold text-amber-400 block mb-1">⚠️ 注意事項：</span>
                      <span className="text-slate-200">{activeOurComp.precautions}</span>
                    </div>
                  )}
                  {activeOurComp.early_mid_late_guide && (
                    <div>
                      <span className="font-bold text-purple-400 block mb-1">🗺️ 前／中／後期營運指南：</span>
                      <span className="text-slate-200">{activeOurComp.early_mid_late_guide}</span>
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
