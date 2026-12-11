import React, { useState, useEffect, useMemo } from 'react';
import { RefreshCw, AlertTriangle, ShieldAlert, BookOpen, ArrowLeft } from 'lucide-react';

// === 新版 Google Sheet (AOV ver202612) CSV 連結 ===
const SHEET_ID = "1h8Xj7t0-3pt0lPRDbdYx9HA94atbBorqWvm1rEZakbE";
const HERO_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent("Hero")}`;
const TACTICS_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent("line up")}`;

const ROLE_FILTERS = ['中路', '凱撒', '打野', '魔龍', '輔助'];

const BLUE_ORDER = [0, 1, 1, 0, 0, 1, 1, 0, 0, 1];
const RED_ORDER  = [1, 0, 0, 1, 1, 0, 0, 1, 1, 0];

const QUEUE_OPTIONS = [
  { id: 'solo', label: '單排', desc: '免選體系・依分配路線與敵方亮牌即時推薦' },
  { id: 'duo', label: '雙排', desc: '免選體系・選 1~2 條分配路線，同頁即時應對推薦' },
  { id: 'trio', label: '三排', desc: '選 1~3 條路線・依路線推薦陣容、3 Ban 與動態轉陣' },
  { id: 'five', label: '五排', desc: '完整五人戰術體系推演與 10 手輪流 BP' }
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

// 判斷 compA 是否克制 compB
const doesCompCounter = (compA, compB) => {
  if (!compA || !compB || compA.comp_id === compB.comp_id) return false;
  const bKeywords = getCompKeywords(compB.comp_name);
  const aKeywords = getCompKeywords(compA.comp_name);
  const aCountersB = bKeywords.some(kw => compA.advantage_vs_text.includes(kw));
  const bWeakToA = aKeywords.some(kw => compB.disadvantage_vs_text.includes(kw));
  return aCountersB || bWeakToA;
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

// 依據 Ban 角組合推測敵方可能想出的體系（核心沒被禁，但懼怕角有多隻被禁）
const inferEnemyCompsFromBans = (bannedHeroes, tacticsDb) => {
  if (bannedHeroes.length < 2 || tacticsDb.length === 0) return [];
  return tacticsDb
    .filter(comp => !comp.core_hero_ids.some(cid => bannedHeroes.some(b => b.id === cid)))
    .map(comp => {
      const matchedBans = bannedHeroes.filter(b => comp.must_ban.includes(b.id));
      if (matchedBans.length < 2) return null;
      return {
        ...comp,
        matchScore: matchedBans.length * 30,
        matchReasons: [`禁角傾向:${matchedBans.map(b => b.name).join(',')}`],
        fromBanHint: true
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.matchScore - a.matchScore);
};

// 取得針對某敵方體系的「逆 Counter」英雄集合
const getAntiCompHeroSets = (enemyComp, tacticsDb) => {
  const directCounterIds = new Set();
  const counterCompCoreIds = new Set();
  const counterCompSynergyIds = new Set();
  if (!enemyComp) return { directCounterIds, counterCompCoreIds, counterCompSynergyIds };

  (enemyComp.must_ban || []).forEach(id => directCounterIds.add(id));
  tacticsDb.forEach(comp => {
    if (doesCompCounter(comp, enemyComp)) {
      comp.core_hero_ids.forEach(id => counterCompCoreIds.add(id));
      comp.synergy_hero_ids.forEach(id => counterCompSynergyIds.add(id));
    }
  });
  return { directCounterIds, counterCompCoreIds, counterCompSynergyIds };
};

export default function App() {
  const [HERO_DB, setHERO_DB] = useState([]);
  const [TACTICS_DB, setTACTICS_DB] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  // 核心流程狀態
  // init -> queue_select -> side_select -> role_select (單/雙/三排) -> initial_comp (三/五排/冠軍賽)
  // -> ban -> adjust_comp (三/五排/冠軍賽) -> party_draft (單/雙/三排) / draft (五排/冠軍賽) -> analysis
  const [phase, setPhase] = useState('init');
  const [gameMode, setGameMode] = useState('ranked'); // 'ranked' | 'tournament'
  const [queueSize, setQueueSize] = useState('solo'); // 'solo' | 'duo' | 'trio' | 'five'
  const [isFirstPick, setIsFirstPick] = useState(true);

  // 單排 / 雙排 / 三排 路線與隊友選角狀態
  const [myRole, setMyRole] = useState(null);
  const [partnerRoles, setPartnerRoles] = useState([]); // 雙排 0~1 條、三排 0~2 條
  const [recRoleTab, setRecRoleTab] = useState(null); // 推薦列目前檢視的路線
  const [partyTarget, setPartyTarget] = useState('self'); // 'self' | 'ally' | 'enemy'
  const [myHeroId, setMyHeroId] = useState(null);
  const [partnerHeroMap, setPartnerHeroMap] = useState({}); // { [role]: heroId }

  // 路線篩選（單選，重複點同一個取消）
  const [roleFilter, setRoleFilter] = useState(null);

  const [selectedComp, setSelectedComp] = useState(null);
  const [adjustReason, setAdjustReason] = useState("");

  const [bannedHeroes, setBannedHeroes] = useState([]);
  const [ourPicks, setOurPicks] = useState([]);
  const [enemyPicks, setEnemyPicks] = useState([]);

  const isSoloMode = gameMode === 'ranked' && queueSize === 'solo';
  const isDuoMode = gameMode === 'ranked' && queueSize === 'duo';
  const isTrioMode = gameMode === 'ranked' && queueSize === 'trio';
  const isPartyMode = isSoloMode || isDuoMode || isTrioMode;
  const usesCompSelection = isTrioMode || (gameMode === 'ranked' && queueSize === 'five') || gameMode === 'tournament';

  const assignedRoles = useMemo(
    () => [myRole, ...partnerRoles].filter(Boolean),
    [myRole, partnerRoles]
  );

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
    setMyRole(null);
    setPartnerRoles([]);
    setRecRoleTab(null);
    setPartyTarget('self');
    setMyHeroId(null);
    setPartnerHeroMap({});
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

  // 敵方與我方體系即時預測（選角優先；未選角時退回用 Ban 角傾向推估敵方體系）
  const predictedEnemyCompsFromPicks = useMemo(() => matchCompsFromPicks(enemyPicks, TACTICS_DB), [enemyPicks, TACTICS_DB]);
  const predictedEnemyCompsFromBans = useMemo(() => inferEnemyCompsFromBans(bannedHeroes, TACTICS_DB), [bannedHeroes, TACTICS_DB]);
  const predictedEnemyComps = predictedEnemyCompsFromPicks.length > 0 ? predictedEnemyCompsFromPicks : predictedEnemyCompsFromBans;

  const predictedOurComps = useMemo(() => matchCompsFromPicks(ourPicks, TACTICS_DB), [ourPicks, TACTICS_DB]);

  const finalEnemyComp = predictedEnemyComps.length > 0 ? predictedEnemyComps[0] : null;
  const activeOurComp = usesCompSelection ? (selectedComp || predictedOurComps[0] || null) : (predictedOurComps[0] || null);

  const myHero = useMemo(() => ourPicks.find(p => p.id === myHeroId) || null, [ourPicks, myHeroId]);
  const partnerHeroIds = useMemo(() => Object.values(partnerHeroMap).filter(Boolean), [partnerHeroMap]);

  // 針對敵方預測體系的逆 Counter 英雄集合
  const antiEnemyCompSets = useMemo(
    () => getAntiCompHeroSets(finalEnemyComp, TACTICS_DB),
    [finalEnemyComp, TACTICS_DB]
  );

  // 三排專屬：依分配路線排序推薦陣容
  const trioRankedComps = useMemo(() => {
    if (!isTrioMode || TACTICS_DB.length === 0) return TACTICS_DB.map(c => ({ ...c, fitScore: 0, coveredRoles: [], matchedRoleHeroes: [] }));
    return TACTICS_DB.map(comp => {
      const coveredRolesSet = new Set();
      const matchedRoleHeroes = [];
      let fitScore = 0;

      comp.core_hero_ids.forEach(cid => {
        const h = HERO_DB.find(x => x.id === cid);
        if (!h) return;
        const hitRole = assignedRoles.find(r => h.roles.includes(r));
        if (hitRole) {
          coveredRolesSet.add(hitRole);
          fitScore += 120;
          matchedRoleHeroes.push(`${h.name}(核心)`);
        }
      });

      comp.synergy_hero_ids.forEach(sid => {
        const h = HERO_DB.find(x => x.id === sid);
        if (!h) return;
        const hitRole = assignedRoles.find(r => h.roles.includes(r));
        if (hitRole) {
          coveredRolesSet.add(hitRole);
          fitScore += 45;
          if (matchedRoleHeroes.length < 5) matchedRoleHeroes.push(h.name);
        }
      });

      // 覆蓋越多分配路線，額外加分
      fitScore += coveredRolesSet.size * 80;
      return {
        ...comp,
        fitScore,
        coveredRoles: Array.from(coveredRolesSet),
        matchedRoleHeroes
      };
    }).sort((a, b) => b.fitScore - a.fitScore);
  }, [isTrioMode, TACTICS_DB, HERO_DB, assignedRoles]);

  const maxBans = gameMode === 'tournament' ? (currentTurn >= 6 ? 8 : 4) : 10;
  const isPhase2Ban = gameMode === 'tournament' && currentTurn >= 6;
  const enemyFilledRoles = useMemo(() => enemyPicks.map(p => p.roles[0]), [enemyPicks]);

  // 全模式即時動態 Top 3 Ban 推薦（每點一隻 Ban 角都會即時重算）
  const recommendedBans = useMemo(() => {
    if (HERO_DB.length === 0) return [];
    const laneMetaHeroes = HERO_DB.filter(h => h.is_meta && assignedRoles.some(r => h.roles.includes(r)));

    return HERO_DB
      .filter(h =>
        !bannedHeroes.some(b => b.id === h.id) &&
        !ourPicks.some(p => p.id === h.id) &&
        !enemyPicks.some(e => e.id === h.id)
      )
      .filter(h => !(isPhase2Ban && h.roles.every(r => enemyFilledRoles.includes(r))))
      .map(h => {
        let score = 0;
        let reason = '';

        if (h.trap) score -= 1000;

        if (usesCompSelection && selectedComp) {
          const isOurCore = selectedComp.core_hero_ids.includes(h.id);
          const isOurSynergy = selectedComp.synergy_hero_ids.includes(h.id);
          if (isOurCore) score -= 600;
          else if (isOurSynergy) score -= 250;

          if (selectedComp.must_ban.includes(h.id)) {
            score += 320;
            reason = '威脅我方體系';
          }
        }

        // 若已預測到敵方可能體系，優先拆核心／斷連動
        if (finalEnemyComp) {
          if (finalEnemyComp.core_hero_ids.includes(h.id)) {
            score += 280;
            reason = reason || '拆敵核心';
          } else if (finalEnemyComp.synergy_hero_ids.includes(h.id)) {
            score += 150;
            reason = reason || '斷敵連動';
          }
        }

        // 單排／雙排：優先禁用版本強勢角與會壓制我方分配路線強勢角的威脅角色
        if (isSoloMode || isDuoMode) {
          const counteredCount = laneMetaHeroes.filter(m => textContainsHero(h.countersText, m.name)).length;
          if (counteredCount >= 2) {
            score += 160;
            reason = reason || `壓制${myRole || '我方'}線`;
          }
          if (h.is_meta) {
            score += 180;
            reason = reason || '版本強勢必防';
          }
        } else {
          if (h.is_meta) {
            score += 120;
            reason = reason || '版本強勢角';
          }
        }

        return { ...h, banScore: score, banReason: reason || '高威脅建議' };
      })
      .filter(h => h.banScore > 0)
      .sort((a, b) => b.banScore - a.banScore)
      .slice(0, 3);
  }, [
    HERO_DB,
    bannedHeroes,
    ourPicks,
    enemyPicks,
    isPhase2Ban,
    enemyFilledRoles,
    usesCompSelection,
    selectedComp,
    finalEnemyComp,
    isSoloMode,
    isDuoMode,
    assignedRoles,
    myRole
  ]);

  // 共用英雄即時評分（支援單/雙/三/五排及冠軍賽：體系 + 單角克制 + 逆剋敵方體系 + 隊友連動 + 強勢角）
  const scoreHeroForOurTeam = (hero, targetRoleForParty = null) => {
    let score = 0;
    let reasons = [];

    if (hero.trap) score -= 2000;

    // 1. 體系核心／連動（三排／五排／冠軍賽）
    if (usesCompSelection && selectedComp) {
      if (selectedComp.core_hero_ids.includes(hero.id)) {
        score += 1000;
        reasons.push('核心必選');
      } else if (selectedComp.synergy_hero_ids.includes(hero.id)) {
        score += 500;
        reasons.push('陣容連動');
      }
    }

    // 2. 路線適配與重疊檢查
    if (targetRoleForParty) {
      if (!hero.roles.includes(targetRoleForParty)) {
        score -= 400;
        reasons.push(`非常規${targetRoleForParty}`);
      } else if (hero.is_meta) {
        score += 300;
        reasons.push('萬金油/強勢角');
      }
    } else {
      const filledRoles = ourPicks.map(p => p.roles[0]);
      const isRoleConflict = hero.roles.every(r => filledRoles.includes(r));
      if (isRoleConflict && ourPicks.length > 0) {
        score -= 1000;
        reasons.push('路線重疊');
      } else if (hero.is_meta) {
        score += 300;
        reasons.push('萬金油/強勢角');
      }
    }

    // 3. 單一英雄克制（對比敵方已亮牌）
    enemyPicks.forEach(e => {
      const isSameLane = targetRoleForParty ? e.roles.includes(targetRoleForParty) : false;
      const countersEnemy = textContainsHero(hero.countersText, e.name) || textContainsHero(e.beCountedText, hero.name);
      const counteredByEnemy = textContainsHero(hero.beCountedText, e.name) || textContainsHero(e.countersText, hero.name);

      if (countersEnemy) {
        score += isSameLane ? 240 : 140;
        reasons.push(isSameLane ? `對位壓制:${e.name}` : `完剋:${e.name}`);
      }
      if (counteredByEnemy) {
        score -= isSameLane ? 240 : 140;
        reasons.push(isSameLane ? `對位被剋:${e.name}` : `被剋:${e.name}`);
      }
    });

    // 4. 逆 Counter 敵方預測體系
    if (finalEnemyComp) {
      if (antiEnemyCompSets.directCounterIds.has(hero.id)) {
        score += 180;
        reasons.push('🛡️ 逆剋敵體系');
      } else if (antiEnemyCompSets.counterCompCoreIds.has(hero.id)) {
        score += 150;
        reasons.push('🛡️ 反制陣容核心');
      } else if (antiEnemyCompSets.counterCompSynergyIds.has(hero.id)) {
        score += 90;
        reasons.push('🛡️ 反制陣容連動');
      }
    }

    // 5. 我方已選隊友的自然體系連動（特別適合單排／雙排）
    if (!usesCompSelection && predictedOurComps.length > 0) {
      const allyComp = predictedOurComps[0];
      if (allyComp.core_hero_ids.includes(hero.id)) {
        score += 140;
        reasons.push('搭配隊友核心');
      } else if (allyComp.synergy_hero_ids.includes(hero.id)) {
        score += 90;
        reasons.push('搭配隊友連動');
      }
    }

    return { ...hero, score, reasons };
  };

  // 單／雙／三排：依目前選中的推薦路線分頁（recRoleTab）計算 Top 推薦清單
  const activeRecRole = recRoleTab && assignedRoles.includes(recRoleTab) ? recRoleTab : (assignedRoles[0] || myRole);

  const partyRecommendedHeroes = useMemo(() => {
    if (!isPartyMode || !activeRecRole || HERO_DB.length === 0) return [];
    const currentSlotHeroId = activeRecRole === myRole ? myHeroId : partnerHeroMap[activeRecRole];

    return HERO_DB
      .filter(h =>
        h.roles.includes(activeRecRole) &&
        !bannedHeroes.some(b => b.id === h.id) &&
        !enemyPicks.some(e => e.id === h.id) &&
        !ourPicks.some(p => p.id === h.id && p.id !== currentSlotHeroId)
      )
      .map(h => scoreHeroForOurTeam(h, activeRecRole))
      .sort((a, b) => b.score - a.score);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isPartyMode,
    activeRecRole,
    HERO_DB,
    myRole,
    myHeroId,
    partnerHeroMap,
    bannedHeroes,
    enemyPicks,
    ourPicks,
    usesCompSelection,
    selectedComp,
    finalEnemyComp,
    antiEnemyCompSets,
    predictedOurComps
  ]);

  // 五排／冠軍賽：我方回合即時 Top 4 推薦清單
  const draftRecommendedHeroes = useMemo(() => {
    if (phase !== 'draft' || draftOrder[currentTurn] !== 0 || HERO_DB.length === 0) return [];
    return HERO_DB
      .filter(h =>
        !ourPicks.some(p => p.id === h.id) &&
        !enemyPicks.some(e => e.id === h.id) &&
        !bannedHeroes.some(b => b.id === h.id)
      )
      .map(h => scoreHeroForOurTeam(h, null))
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    phase,
    draftOrder,
    currentTurn,
    HERO_DB,
    ourPicks,
    enemyPicks,
    bannedHeroes,
    usesCompSelection,
    selectedComp,
    finalEnemyComp,
    antiEnemyCompSets,
    predictedOurComps
  ]);

  // Ban 完進入選角或觸發轉陣檢驗
  const handleBanComplete = () => {
    // 單排／雙排：免轉陣檢驗，直接進入同頁選角
    if (isSoloMode || isDuoMode) {
      setRecRoleTab(myRole);
      if (isFirstPick) {
        setPartyTarget('self');
        setRoleFilter(myRole);
      } else {
        setPartyTarget('enemy');
        setRoleFilter(null);
      }
      setPhase('party_draft');
      return;
    }

    const bannedCore = bannedHeroes.find(b => selectedComp?.core_hero_ids.includes(b.id));
    const banHintEnemyComp = predictedEnemyCompsFromBans[0] || null;
    const isCounteredByBanHint = Boolean(selectedComp && banHintEnemyComp && doesCompCounter(banHintEnemyComp, selectedComp));

    // 三排額外檢查：是否分配路線中原本陣容可用英雄被禁光，或有多隻連動角被禁
    let trioCompCrippledReason = "";
    if (isTrioMode && selectedComp) {
      const bannedSynergies = bannedHeroes.filter(b => selectedComp.synergy_hero_ids.includes(b.id));
      const allCompIds = [...selectedComp.core_hero_ids, ...selectedComp.synergy_hero_ids];
      const remainingRoleCompHeroes = HERO_DB.filter(
        h => allCompIds.includes(h.id) && !bannedHeroes.some(b => b.id === h.id) && assignedRoles.some(r => h.roles.includes(r))
      );
      if (remainingRoleCompHeroes.length === 0 && allCompIds.length > 0) {
        trioCompCrippledReason = `原本陣容適合你分配路線的英雄皆已被禁用，建議更換體系！`;
      } else if (bannedSynergies.length >= 2) {
        trioCompCrippledReason = `陣容多達 ${bannedSynergies.length} 位關鍵連動角（${bannedSynergies.map(b => b.name).join('、')}）被禁用，建議評估是否轉陣！`;
      }
    }

    setRoleFilter(null);

    if (bannedCore) {
      setAdjustReason(`必備核心英雄 [${bannedCore.name}] 被禁用，請調整陣容！`);
      setPhase('adjust_comp');
    } else if (trioCompCrippledReason) {
      setAdjustReason(trioCompCrippledReason);
      setPhase('adjust_comp');
    } else if (isCounteredByBanHint) {
      setAdjustReason(`依禁角傾向推測敵方可能出【${banHintEnemyComp.comp_name}】，該體系克制我方原定陣容，建議評估轉陣！`);
      setPhase('adjust_comp');
    } else if (gameMode === 'tournament' && currentTurn === 6) {
      setAdjustReason(`第二階段 Ban 角結束！請參考最新 8 Ban 與雙方前 3 選狀態，決定最後 2 選是否轉陣！`);
      setPhase('adjust_comp');
    } else if (isTrioMode) {
      // 三排無明顯差別，不強制跳轉陣，直接進入選角
      setRecRoleTab(myRole);
      if (isFirstPick) {
        setPartyTarget('self');
        setRoleFilter(myRole);
      } else {
        setPartyTarget('enemy');
        setRoleFilter(null);
      }
      setPhase('party_draft');
    } else {
      setPhase('draft');
    }
  };

  // 五排／冠軍賽：輪流選角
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

  // 單／雙／三排：鎖定指定路線槽位（自己或隊友）的英雄
  const selectPartyRoleHero = (hero, roleSlot) => {
    if (enemyPicks.some(e => e.id === hero.id) || bannedHeroes.some(b => b.id === hero.id)) return;

    if (roleSlot === myRole) {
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
    } else {
      const existingPartnerHeroId = partnerHeroMap[roleSlot];
      const alreadyInOur = ourPicks.some(p => p.id === hero.id);
      if (alreadyInOur) {
        setPartnerHeroMap(prev => ({ ...prev, [roleSlot]: hero.id }));
        return;
      }
      if (existingPartnerHeroId && ourPicks.some(p => p.id === existingPartnerHeroId)) {
        setOurPicks(ourPicks.map(p => (p.id === existingPartnerHeroId ? hero : p)));
        setPartnerHeroMap(prev => ({ ...prev, [roleSlot]: hero.id }));
      } else if (ourPicks.length < 5) {
        setOurPicks([...ourPicks, hero]);
        setPartnerHeroMap(prev => ({ ...prev, [roleSlot]: hero.id }));
      }
    }
  };

  // 單／雙／三排：點擊下方清單加入目前對象
  const handlePartyPick = (hero) => {
    if (partyTarget === 'self') {
      selectPartyRoleHero(hero, myRole);
    } else if (partyTarget === 'ally') {
      if (ourPicks.length < 5 && !ourPicks.some(p => p.id === hero.id)) {
        setOurPicks([...ourPicks, hero]);
        // 若剛好符合某位還沒選角的組隊隊友路線，自動歸類到該路線標籤
        const matchingUnfilledPartnerRole = partnerRoles.find(
          r => !partnerHeroMap[r] && hero.roles.includes(r)
        );
        if (matchingUnfilledPartnerRole) {
          setPartnerHeroMap(prev => ({ ...prev, [matchingUnfilledPartnerRole]: hero.id }));
        }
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
      setPartnerHeroMap(prev => {
        const next = { ...prev };
        Object.keys(next).forEach(k => {
          if (next[k] === heroId) delete next[k];
        });
        return next;
      });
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

  const switchPartyTarget = (target) => {
    setPartyTarget(target);
    if (target === 'self') setRoleFilter(myRole);
    else setRoleFilter(null);
  };

  // 雙排／三排：切換隊友路線（雙排最多 1 條、三排最多 2 條）
  const togglePartnerRole = (role) => {
    if (role === myRole) return;
    const maxPartners = isDuoMode ? 1 : 2;
    setPartnerRoles(prev => {
      if (prev.includes(role)) return prev.filter(r => r !== role);
      if (prev.length >= maxPartners) {
        return [...prev.slice(1), role];
      }
      return [...prev, role];
    });
  };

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

  // 單／雙／三排：個人與組隊交戰分析
  const partyMatchupAnalysis = useMemo(() => {
    if (!isPartyMode || !myHero) return null;
    const laneEnemies = enemyPicks.filter(e => myRole && e.roles.includes(myRole));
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
      combatTips.push(`對位焦點：敵方 ${laneEnemies.map(e => e.name).join('、')} 與你同為 ${myRole} 路線，對線換血前留意其技能冷卻與打野動向。`);
    }
    if (weCounter.length > 0) {
      combatTips.push(`主動優勢：你對【${weCounter.map(e => e.name).join('、')}】具克制優勢，可積極搶線權或針對該點開戰。`);
    }
    if (theyCounter.length > 0) {
      combatTips.push(`防範威脅：敵方【${theyCounter.map(e => e.name).join('、')}】克制你，團戰避免先手吃招，必要時提早出防禦／保命裝。`);
    }
    if (partnerHeroIds.length > 0) {
      const partnerNames = ourPicks.filter(p => partnerHeroIds.includes(p.id)).map(p => p.name);
      if (partnerNames.length > 0) {
        combatTips.push(`組隊連動：你與隊友（${partnerNames.join('、')}）可優先同步清線與控視野，集中打對方關鍵弱點位。`);
      }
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
  }, [isPartyMode, myHero, enemyPicks, myRole, partnerHeroIds, ourPicks]);

  // 整體陣容結構與體系對抗提醒
  const teamBalanceWarnings = useMemo(() => {
    const tips = [];
    if (activeOurComp && finalEnemyComp) {
      if (doesCompCounter(activeOurComp, finalEnemyComp)) {
        tips.push(`體系優勢：我方【${activeOurComp.comp_name}】克制敵方【${finalEnemyComp.comp_name}】，照節奏營運即可擴大優勢。`);
      } else if (doesCompCounter(finalEnemyComp, activeOurComp)) {
        tips.push(`體系劣勢：敵方【${finalEnemyComp.comp_name}】克制我方【${activeOurComp.comp_name}】，切忌照對方節奏正面接團，善用轉線避戰與抓單。`);
      }
    }
    if (ourPicks.length >= 3) {
      const ourMagic = ourPicks.filter(p => p.damage_type === '魔法' || p.damage_type === '混傷').length;
      const ourPhys = ourPicks.filter(p => p.damage_type === '物理' || p.damage_type === '混傷').length;
      const ourTrue = ourPicks.filter(p => p.has_true_damage).length;
      if (ourMagic === 0) tips.push("我方缺乏魔法傷害，敵方堆物防會大幅降低我方團戰輸出，需提早出破陣／王者等穿透裝。");
      if (ourPhys === 0) tips.push("我方偏重魔法傷害，推塔與打物件速度較慢，團戰勝出後要集中資源推兵線。");
      if (ourTrue === 0 && enemyPicks.some(e => e.roles.includes('凱撒') || e.roles.includes('輔助'))) {
        tips.push("我方無真傷角，面對敵方前排坦克時射手／法師需留意切坦裝（天叢雲／混沌法杖）。");
      }
    }
    return tips;
  }, [activeOurComp, finalEnemyComp, ourPicks, enemyPicks]);

  // 三排選角即時風險檢測（例如：我方必備核心被敵方搶走）
  const trioCoreStolen = useMemo(() => {
    if (!isTrioMode || !selectedComp) return null;
    return enemyPicks.find(e => selectedComp.core_hero_ids.includes(e.id)) || null;
  }, [isTrioMode, selectedComp, enemyPicks]);

  const queueLabel = QUEUE_OPTIONS.find(q => q.id === queueSize)?.label || '';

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
                className="w-full p-4 rounded-xl border text-left transition-all active:scale-98 bg-slate-800 border-slate-700 hover:border-blue-400"
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold text-lg">{q.label}</span>
                  <span className="text-[10px] bg-blue-950 text-blue-300 border border-blue-500/30 px-2 py-0.5 rounded-full">
                    {q.id === 'five' ? '五人體系' : q.id === 'trio' ? '路線+體系' : '快速即時'}
                  </span>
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
              排位賽・{queueLabel}
            </div>
            <h2 className="text-xl font-bold text-yellow-400">Step 2: 選擇選角順序</h2>
          </div>

          <div className="space-y-4">
            <button
              onClick={() => {
                setIsFirstPick(true);
                setMyRole(null);
                setPartnerRoles([]);
                setPhase(queueSize === 'five' ? 'initial_comp' : 'role_select');
              }}
              className="w-full bg-blue-600 hover:bg-blue-500 active:scale-95 transition-all p-5 rounded-xl font-bold text-lg shadow-lg"
            >
              藍方首選（先亮牌）
            </button>
            <button
              onClick={() => {
                setIsFirstPick(false);
                setMyRole(null);
                setPartnerRoles([]);
                setPhase(queueSize === 'five' ? 'initial_comp' : 'role_select');
              }}
              className="w-full bg-red-600 hover:bg-red-500 active:scale-95 transition-all p-5 rounded-xl font-bold text-lg shadow-lg"
            >
              紅方後選（敵方先亮牌）
            </button>
          </div>
        </div>
      )}

      {/* ================= 單排 / 雙排 / 三排 Step 3：路線選擇 ================= */}
      {phase === 'role_select' && (
        <div className="flex flex-col pt-4 pb-6">
          <button onClick={() => setPhase('side_select')} className="self-start text-xs text-slate-400 hover:text-white flex items-center gap-1 mb-4">
            <ArrowLeft size={14} /> 返回藍紅方選擇
          </button>
          <div className="text-center mb-5">
            <div className="inline-block bg-slate-800 text-slate-300 text-xs px-3 py-1 rounded-full mb-2 border border-slate-600">
              {queueLabel}・{isFirstPick ? '藍方首選' : '紅方後選'}
            </div>
            <h2 className="text-xl font-bold text-yellow-400 mb-1">Step 3: 選擇被分配的路線</h2>
            <p className="text-xs text-slate-400">
              {isSoloMode && '單排免選體系，點選你的路線直接進入 Ban 角'}
              {isDuoMode && '你的路線必選；雙排隊友路線為選填（沒選也能直接下一步）'}
              {isTrioMode && '你的路線必選；三排隊友路線可選填 0~2 條，接著推薦陣容'}
            </p>
          </div>

          {/* 單排：一鍵選完直接進 Ban */}
          {isSoloMode && (
            <div className="grid grid-cols-1 gap-3">
              {ROLE_FILTERS.map(role => (
                <button
                  key={role}
                  onClick={() => {
                    setMyRole(role);
                    setPartnerRoles([]);
                    setRecRoleTab(role);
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
          )}

          {/* 雙排／三排：同頁兩區塊（我的路線必選 + 隊友路線選填） */}
          {(isDuoMode || isTrioMode) && (
            <div className="space-y-5">
              {/* 區塊一：我自己的路線（必選） */}
              <div className="bg-blue-950/30 border border-blue-500/30 rounded-2xl p-4">
                <div className="flex justify-between items-center mb-3">
                  <h3 className="font-bold text-blue-300 text-sm">🎯 我的路線</h3>
                  <span className="text-[10px] bg-blue-600 text-white px-2 py-0.5 rounded-full">必選 1 條</span>
                </div>
                <div className="grid grid-cols-5 gap-1.5">
                  {ROLE_FILTERS.map(role => {
                    const selected = myRole === role;
                    return (
                      <button
                        key={role}
                        onClick={() => {
                          setMyRole(role);
                          setPartnerRoles(prev => prev.filter(r => r !== role));
                        }}
                        className={`py-3 rounded-xl font-bold text-sm border transition-all active:scale-95 ${
                          selected
                            ? 'bg-blue-600 border-blue-300 text-white shadow-lg'
                            : 'bg-slate-800/90 border-slate-700 text-slate-300 hover:border-blue-500/50'
                        }`}
                      >
                        {role}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 區塊二：組隊隊友路線（選填） */}
              <div className="bg-slate-800/70 border border-slate-700 rounded-2xl p-4">
                <div className="flex justify-between items-center mb-3">
                  <h3 className="font-bold text-yellow-300 text-sm">
                    🤝 {isDuoMode ? '雙排隊友路線' : '三排隊友路線'}
                  </h3>
                  <span className="text-[10px] bg-slate-700 text-slate-300 px-2 py-0.5 rounded-full">
                    選填・已選 {partnerRoles.length}/{isDuoMode ? 1 : 2}
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-1.5">
                  {ROLE_FILTERS.map(role => {
                    const isMine = myRole === role;
                    const selected = partnerRoles.includes(role);
                    return (
                      <button
                        key={role}
                        disabled={isMine}
                        onClick={() => togglePartnerRole(role)}
                        className={`py-3 rounded-xl font-bold text-sm border transition-all active:scale-95 ${
                          isMine
                            ? 'bg-slate-900/50 border-slate-800 text-slate-600 cursor-not-allowed'
                            : selected
                            ? 'bg-yellow-500 border-yellow-300 text-slate-950 shadow-lg'
                            : 'bg-slate-800 border-slate-700 text-slate-300 hover:border-yellow-500/50'
                        }`}
                      >
                        {role}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px] text-slate-400 mt-2.5">
                  可不填直接進入下一步；重複點擊已選路線即可取消。
                </p>
              </div>

              <button
                disabled={!myRole}
                onClick={() => {
                  setRecRoleTab(myRole);
                  setRoleFilter(null);
                  if (isDuoMode) setPhase('ban');
                  else setPhase('initial_comp');
                }}
                className="w-full bg-blue-600 hover:bg-blue-500 disabled:bg-slate-700 disabled:text-slate-400 active:scale-95 transition-all p-4 rounded-xl font-bold text-base shadow-lg"
              >
                {!myRole
                  ? '請先選擇「我的路線」'
                  : isDuoMode
                  ? `確認路線 (${assignedRoles.join(' + ')})，進入 10 Ban`
                  : `確認路線 (${assignedRoles.join(' + ')})，推薦適配陣容`}
              </button>
            </div>
          )}
        </div>
      )}

      {/* ================= 三排 / 五排 / 冠軍賽：初始陣容選擇 ================= */}
      {phase === 'initial_comp' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-4 shrink-0">
            <div className="inline-block bg-slate-800 text-slate-300 text-xs px-3 py-1 rounded-full mb-2 border border-slate-600">
              {gameMode === 'tournament'
                ? '🏆 冠軍賽模式 (8 Ban 分段)'
                : `⚔️ 排位賽・${queueLabel} (10 Ban)`}
            </div>
            <h2 className="font-bold text-xl text-yellow-400 tracking-wide">
              {isTrioMode ? 'Step 4: 依分配路線推薦陣容' : '選擇初始戰術體系'}
            </h2>
            {isTrioMode && (
              <p className="text-xs text-blue-300 mt-1">
                分配路線：{assignedRoles.join(' / ')}（已依路線契合度排序）
              </p>
            )}
          </div>
          <div className="space-y-3 overflow-y-auto flex-1 pb-4">
            {(isTrioMode ? trioRankedComps : TACTICS_DB).map(comp => (
              <button
                key={comp.comp_id}
                onClick={() => { setSelectedComp(comp); setRoleFilter(null); setPhase('ban'); }}
                className={`w-full p-4 rounded-xl border text-left transition-all active:scale-98 ${
                  isTrioMode && comp.coveredRoles?.length === assignedRoles.length && comp.coveredRoles.length > 0
                    ? 'bg-blue-950/40 border-blue-500/60 hover:border-blue-400'
                    : 'bg-slate-800 border-slate-700 hover:border-blue-500'
                }`}
              >
                <div className="flex justify-between items-start gap-2 mb-1">
                  <span className="font-bold text-base text-white">{comp.comp_name}</span>
                  {isTrioMode && comp.coveredRoles?.length > 0 && (
                    <span className="text-[10px] bg-blue-600 text-white px-2 py-0.5 rounded-full shrink-0">
                      契合 {comp.coveredRoles.length}/{assignedRoles.length} 路
                    </span>
                  )}
                </div>
                {isTrioMode && comp.matchedRoleHeroes?.length > 0 && (
                  <div className="text-[11px] text-amber-300 mb-1">
                    ✨ 適配英雄：{comp.matchedRoleHeroes.join('、')}
                  </div>
                )}
                {comp.peak_phase && (
                  <div className="text-[11px] text-blue-300 mb-1.5">⏱️ 強勢期：{comp.peak_phase}</div>
                )}
                {comp.must_ban.length > 0 && (
                  <div className="text-[11px] text-red-400 mt-1 flex items-start gap-1">
                    <ShieldAlert size={14} className="shrink-0 mt-0.5" />
                    <span>推薦禁用: {comp.must_ban.slice(0, 3).map(id => HERO_DB.find(h => h.id === id)?.name).filter(Boolean).join(', ')}</span>
                  </div>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ================= 階段：智慧 Ban 角（含即時動態 Top 3 推薦） ================= */}
      {phase === 'ban' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-2.5 shrink-0">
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
                : `雙方同時禁用 (${bannedHeroes.length} / ${maxBans})，若重複可少於 10 隻`}
            </p>
            <div className="mt-2 bg-slate-800/80 p-2 rounded-lg text-xs text-left border border-slate-700 flex justify-between items-center gap-2">
              {usesCompSelection ? (
                <span className="truncate"><span className="text-yellow-400 font-bold">🎯 我方體系：</span>{selectedComp?.comp_name}</span>
              ) : (
                <span className="truncate"><span className="text-yellow-400 font-bold">🎯 {queueLabel}路線：</span>{assignedRoles.join(' / ')}</span>
              )}
              <span className="text-[10px] text-slate-400 shrink-0">{isFirstPick ? '藍方首選' : '紅方後選'}</span>
            </div>
          </div>

          {/* 即時動態 Top 3 Ban 推薦列 */}
          {recommendedBans.length > 0 && (
            <div className="bg-red-950/30 border border-red-500/40 rounded-xl p-2 mb-2 shrink-0">
              <div className="flex justify-between items-center mb-1.5">
                <span className="text-[11px] font-bold text-red-300">
                  🔥 即時推薦 3 Ban {finalEnemyComp ? `（已參考敵方傾向）` : ''}
                </span>
                <span className="text-[10px] text-slate-400">點擊直接禁用</span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {recommendedBans.map(h => (
                  <button
                    key={h.id}
                    onClick={() => {
                      if (bannedHeroes.length < maxBans && !bannedHeroes.some(b => b.id === h.id)) {
                        setBannedHeroes([...bannedHeroes, h]);
                      }
                    }}
                    className="bg-slate-900/80 hover:bg-red-950 border border-red-500/50 rounded-lg p-1.5 text-center transition-all active:scale-95"
                  >
                    <div className="font-bold text-xs text-white truncate">{h.name}</div>
                    <div className="text-[9px] text-red-300 truncate">{h.banReason}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 已禁用清單（點擊可取消） */}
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

          {/* 5 路單選 Filter 列 */}
          {renderRoleFilterBar()}

          <div className="grid grid-cols-3 gap-2 overflow-y-auto pr-1 flex-1 pb-4">
            {[...HERO_DB]
              .filter(h => !ourPicks.some(p => p.id === h.id) && !enemyPicks.some(e => e.id === h.id))
              .filter(h => !roleFilter || h.roles.includes(roleFilter))
              .sort((a, b) => {
                const aIsEnemyFilled = isPhase2Ban && a.roles.every(r => enemyFilledRoles.includes(r));
                const bIsEnemyFilled = isPhase2Ban && b.roles.every(r => enemyFilledRoles.includes(r));
                if (aIsEnemyFilled !== bIsEnemyFilled) return aIsEnemyFilled ? 1 : -1;

                const aTop = recommendedBans.some(r => r.id === a.id) ? 1 : 0;
                const bTop = recommendedBans.some(r => r.id === b.id) ? 1 : 0;
                if (aTop !== bTop) return bTop - aTop;

                if (usesCompSelection && selectedComp) {
                  const aMust = selectedComp.must_ban.includes(a.id) ? 1 : 0;
                  const bMust = selectedComp.must_ban.includes(b.id) ? 1 : 0;
                  if (aMust !== bMust) return bMust - aMust;

                  const aSys = (selectedComp.core_hero_ids.includes(a.id) || selectedComp.synergy_hero_ids.includes(a.id)) ? 1 : 0;
                  const bSys = (selectedComp.core_hero_ids.includes(b.id) || selectedComp.synergy_hero_ids.includes(b.id)) ? 1 : 0;
                  if (aSys !== bSys) return aSys - bSys;
                }

                return (b.is_meta ? 1 : 0) - (a.is_meta ? 1 : 0);
              })
              .map(h => {
                const isBanned = bannedHeroes.find(b => b.id === h.id);
                const isTopRec = recommendedBans.some(r => r.id === h.id);
                const isMustBan = usesCompSelection && selectedComp?.must_ban.includes(h.id);
                const isOurSystem = usesCompSelection && (selectedComp?.core_hero_ids.includes(h.id) || selectedComp?.synergy_hero_ids.includes(h.id));
                const isEnemyFilled = isPhase2Ban && h.roles.every(r => enemyFilledRoles.includes(r));

                let borderColor = 'border-slate-700';
                let badge = null;
                let visualClass = '';

                if (isEnemyFilled) {
                  visualClass = 'opacity-30 grayscale';
                } else if (isTopRec) {
                  borderColor = 'border-red-500 shadow-[0_0_8px_rgba(239,68,68,0.5)]';
                  badge = '推薦Ban';
                } else if (isMustBan) {
                  borderColor = 'border-red-500/80';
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
                      <span className={`absolute -top-2 -right-2 text-[9px] px-1.5 py-0.5 rounded-full text-white ${isTopRec || isMustBan ? 'bg-red-600' : 'bg-amber-600'}`}>{badge}</span>
                    )}
                  </button>
                );
              })}
          </div>

          <button onClick={handleBanComplete} className="w-full bg-red-600 hover:bg-red-500 active:scale-95 transition-all p-4 rounded-xl font-bold text-lg shadow-lg shrink-0 mt-2">
            {isSoloMode || isDuoMode ? `完成 Ban 角，進入${queueLabel}選角` : '完成 Ban 角並檢驗陣容'}
          </button>
        </div>
      )}

      {/* ================= 單排 / 雙排 / 三排：同頁即時選角與敵方點選 ================= */}
      {phase === 'party_draft' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          {/* 頂部禁用列 */}
          {bannedHeroes.length > 0 && (
            <div className="flex gap-1.5 mb-1.5 shrink-0 overflow-x-auto text-[10px] items-center bg-slate-950/50 p-1.5 rounded-lg border border-red-900/30">
              <span className="text-red-500 font-bold ml-1 shrink-0">禁用:</span>
              <div className="flex gap-1 whitespace-nowrap">
                {bannedHeroes.map(b => <span key={b.id} className="bg-red-950/80 text-slate-400 px-1.5 py-0.5 rounded border border-red-900/40">{b.name}</span>)}
              </div>
            </div>
          )}

          {/* 三排專屬：目前體系與即時轉陣提醒 */}
          {isTrioMode && selectedComp && (
            <div className="flex items-center justify-between gap-2 mb-1.5 bg-slate-800/60 px-2.5 py-1.5 rounded-lg border border-slate-700 text-xs shrink-0">
              <div className="truncate">
                <span className="text-slate-400">體系：</span>
                <span className="text-yellow-400 font-bold">{selectedComp.comp_name}</span>
              </div>
              <button
                onClick={() => {
                  setAdjustReason(
                    trioCoreStolen
                      ? `必備核心 [${trioCoreStolen.name}] 被敵方搶走，請評估轉陣！`
                      : `依目前雙方選角狀態重新評估體系：`
                  );
                  setPhase('adjust_comp');
                }}
                className={`text-[10px] px-2 py-0.5 rounded font-bold shrink-0 ${
                  trioCoreStolen
                    ? 'bg-red-600 text-white animate-pulse'
                    : 'bg-slate-700 text-slate-200 hover:bg-slate-600'
                }`}
              >
                {trioCoreStolen ? `核心被搶・轉陣` : '換體系'}
              </button>
            </div>
          )}

          {/* 雙方已選陣容（隨時點擊移除） */}
          <div className="flex gap-2 mb-2 shrink-0 items-start">
            <div className="flex-1 bg-blue-950/30 border border-blue-500/20 rounded-lg p-2 min-h-[64px]">
              <h3 className="text-[11px] font-bold text-blue-400 mb-1 border-b border-blue-500/20 pb-1 flex justify-between">
                <span>我方 ({queueLabel})</span><span>{ourPicks.length}/5</span>
              </h3>
              <div className="flex flex-wrap gap-1">
                {ourPicks.length === 0 ? <span className="text-[10px] text-slate-500">尚未選擇</span> :
                  ourPicks.map(p => {
                    const isSelf = p.id === myHeroId;
                    const partnerRoleTag = Object.keys(partnerHeroMap).find(r => partnerHeroMap[r] === p.id);
                    return (
                      <button
                        key={p.id}
                        onClick={() => removePick(p.id, true)}
                        className={`text-[11px] px-1.5 py-0.5 rounded border transition-colors flex items-center gap-1 ${
                          isSelf
                            ? 'bg-yellow-500/20 text-yellow-200 border-yellow-400 font-bold hover:bg-red-900/80 hover:border-red-500'
                            : partnerRoleTag
                            ? 'bg-sky-900/60 text-sky-100 border-sky-500/60 hover:bg-red-900/80 hover:border-red-500'
                            : 'bg-blue-900/60 text-blue-100 border-blue-700/50 hover:bg-red-900/80 hover:border-red-500'
                        }`}
                      >
                        {isSelf && <span className="text-[9px] bg-yellow-500 text-slate-950 px-1 rounded">我</span>}
                        {!isSelf && partnerRoleTag && <span className="text-[9px] bg-sky-400 text-slate-950 px-1 rounded">{partnerRoleTag}</span>}
                        {p.name} <span className="text-[9px] opacity-70">✕</span>
                      </button>
                    );
                  })
                }
              </div>
            </div>

            <div className="flex-1 bg-red-950/20 border border-red-500/20 rounded-lg p-2 min-h-[64px]">
              <h3 className="text-[11px] font-bold text-red-400 mb-1 border-b border-red-500/20 pb-1 flex justify-between">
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
              {finalEnemyComp && (
                <div className="mt-1.5 pt-1 border-t border-red-900/40 text-[10px] text-red-300 truncate">
                  ⚠️ 敵預測：{finalEnemyComp.comp_name}
                </div>
              )}
            </div>
          </div>

          {/* 分配路線即時推薦條（雙排／三排有選多條路時可切換檢視各路推薦） */}
          <div className="bg-slate-800/80 border border-yellow-500/30 rounded-xl p-2 mb-2 shrink-0">
            <div className="flex justify-between items-center mb-1.5 gap-1">
              <span className="text-[11px] font-bold text-yellow-400 truncate">
                💡 {activeRecRole} 即時推薦 {enemyPicks.length > 0 ? '（含逆剋體系）' : isTrioMode ? '（原陣容最佳）' : '（版本強勢）'}
              </span>
              <span className="text-[10px] text-slate-400 shrink-0">點擊直接鎖角</span>
            </div>

            {assignedRoles.length > 1 && (
              <div className="flex gap-1 mb-1.5">
                {assignedRoles.map(role => {
                  const isMe = role === myRole;
                  const active = activeRecRole === role;
                  return (
                    <button
                      key={role}
                      onClick={() => setRecRoleTab(role)}
                      className={`flex-1 py-1 rounded text-[10px] font-bold border transition-all ${
                        active
                          ? 'bg-yellow-500 text-slate-950 border-yellow-300'
                          : 'bg-slate-900/70 text-slate-300 border-slate-700'
                      }`}
                    >
                      {isMe ? `我・${role}` : `隊友・${role}`}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="grid grid-cols-4 gap-1.5">
              {partyRecommendedHeroes.slice(0, 4).map(h => {
                const isLockedHere = activeRecRole === myRole ? myHeroId === h.id : partnerHeroMap[activeRecRole] === h.id;
                return (
                  <button
                    key={h.id}
                    onClick={() => selectPartyRoleHero(h, activeRecRole)}
                    className={`p-1.5 rounded-lg border text-center transition-all active:scale-95 ${
                      isLockedHere
                        ? 'bg-yellow-500/25 border-yellow-400 text-yellow-200'
                        : 'bg-slate-900/80 border-slate-700 hover:border-blue-400 text-slate-100'
                    }`}
                  >
                    <div className="font-bold text-xs truncate">{h.name}</div>
                    <div className="text-[9px] text-amber-300 truncate">
                      {h.reasons[0] || (h.is_meta ? '強勢角' : activeRecRole)}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 同頁切換目前要點選的陣營對象 */}
          <div className="grid grid-cols-3 gap-1.5 mb-2 shrink-0">
            <button
              onClick={() => switchPartyTarget('self')}
              className={`py-2 rounded-lg text-xs font-bold border transition-all ${
                partyTarget === 'self'
                  ? 'bg-blue-600 border-blue-400 text-white shadow'
                  : 'bg-slate-800/70 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
            >
              🎯 選我方自己
            </button>
            <button
              onClick={() => switchPartyTarget('ally')}
              className={`py-2 rounded-lg text-xs font-bold border transition-all ${
                partyTarget === 'ally'
                  ? 'bg-sky-600 border-sky-400 text-white shadow'
                  : 'bg-slate-800/70 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
            >
              🔵 點我方隊友
            </button>
            <button
              onClick={() => switchPartyTarget('enemy')}
              className={`py-2 rounded-lg text-xs font-bold border transition-all ${
                partyTarget === 'enemy'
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
              .filter(h =>
                !bannedHeroes.some(b => b.id === h.id) &&
                !enemyPicks.some(e => e.id === h.id) &&
                !ourPicks.some(p => p.id === h.id)
              )
              .filter(h => !roleFilter || h.roles.includes(roleFilter))
              .map(h => {
                if (partyTarget === 'self') {
                  return scoreHeroForOurTeam(h, myRole);
                }
                if (partyTarget === 'ally') {
                  const scored = scoreHeroForOurTeam(h, null);
                  // 若屬於隊友分配路線且尚未填滿，額外提權
                  const fitsUnfilledPartner = partnerRoles.some(r => !partnerHeroMap[r] && h.roles.includes(r));
                  if (fitsUnfilledPartner) {
                    scored.score += 180;
                    scored.reasons = ['組隊路線', ...scored.reasons];
                  }
                  return scored;
                }
                // 點敵方英雄
                let score = 0;
                let reasons = [];
                const enemyFilled = enemyPicks.map(p => p.roles[0]);
                if (h.is_meta) score += 100;
                if (h.roles.every(r => enemyFilled.includes(r)) && enemyPicks.length > 0) {
                  score -= 500;
                  reasons.push('路線重疊');
                }
                if (myHero) {
                  if (textContainsHero(myHero.countersText, h.name) || textContainsHero(h.beCountedText, myHero.name)) {
                    reasons.push('我方完剋');
                  }
                  if (textContainsHero(myHero.beCountedText, h.name) || textContainsHero(h.countersText, myHero.name)) {
                    reasons.push('威脅我方');
                  }
                }
                return { ...h, score, reasons };
              })
              .sort((a, b) => b.score - a.score)
              .map(h => (
                <button
                  key={h.id}
                  onClick={() => handlePartyPick(h)}
                  className={`p-3 rounded-xl text-left shadow transition-all duration-150 active:scale-95 border flex flex-col justify-between ${
                    partyTarget !== 'enemy' && h.score >= 500
                      ? 'bg-blue-950/70 border-blue-500 text-blue-100'
                      : partyTarget !== 'enemy' && h.score > 150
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
                    {h.reasons.length > 0 ? h.reasons.slice(0, 3).map((r, idx) => (
                      <span key={idx} className={`text-[9px] font-medium px-1.5 py-0.5 rounded border ${
                        r.includes('重疊') || r.includes('被剋') || r.includes('威脅') || r.includes('非常規')
                          ? 'bg-red-900/30 text-red-400 border-red-900/50'
                          : r.includes('逆剋') || r.includes('反制')
                          ? 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40'
                          : r.includes('連動') || r.includes('核心') || r.includes('組隊')
                          ? 'bg-blue-900/40 text-blue-300 border-blue-500/30'
                          : r.includes('萬金油')
                          ? 'bg-purple-900/50 text-purple-300 border-purple-500/40'
                          : 'bg-black/40 text-yellow-400 border-yellow-500/20'
                      }`}>{r}</span>
                    )) : <span className="text-[9px] text-slate-500 italic">點擊加入{partyTarget === 'self' ? '自己' : partyTarget === 'ally' ? '隊友' : '敵方'}</span>}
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

      {/* ================= 三排 / 五排 / 冠軍賽：動態轉陣 (Adjust Comp) ================= */}
      {phase === 'adjust_comp' && (
        <div className="flex flex-col h-[calc(100vh-2rem)]">
          <div className="text-center mb-4 shrink-0 bg-red-950/40 p-4 rounded-xl border border-red-500/30">
            <AlertTriangle className="mx-auto text-red-400 mb-2" size={32} />
            <h2 className="font-bold text-lg text-red-400 mb-1">戰術需重新評估</h2>
            <p className="text-xs text-red-200">{adjustReason}</p>
          </div>

          {finalEnemyComp && (
            <div className="mb-4 p-3 bg-slate-800/80 rounded-lg border border-slate-700 shrink-0">
              <div className="text-[11px] text-slate-400 mb-1">
                {finalEnemyComp.fromBanHint ? '依禁角傾向推測敵方可能體系：' : '敵方高機率體系：'}
              </div>
              <div className="font-bold text-red-400">{finalEnemyComp.comp_name}</div>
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
                  if (doesCompCounter(comp, finalEnemyComp)) {
                    score += 220;
                    tags.push('🛡️ 完剋敵方體系');
                  }
                  if (doesCompCounter(finalEnemyComp, comp)) {
                    score -= 120;
                    tags.push('⚠️ 被敵方體系克制');
                  }
                }
                ourPicks.forEach(p => {
                  if (comp.core_hero_ids.includes(p.id)) { score += 150; tags.push(`延續核心:${p.name}`); }
                  else if (comp.synergy_hero_ids.includes(p.id)) { score += 50; tags.push(`延續連動:${p.name}`); }
                });
                if (isTrioMode && assignedRoles.length > 0) {
                  const fit = trioRankedComps.find(c => c.comp_id === comp.comp_id);
                  if (fit && fit.coveredRoles?.length > 0) {
                    score += fit.coveredRoles.length * 40;
                    tags.push(`契合分配路線 ${fit.coveredRoles.length}/${assignedRoles.length}`);
                  }
                }
                return { ...comp, score, tags };
              })
              .sort((a, b) => b.score - a.score)
              .map(comp => (
                <button
                  key={comp.comp_id}
                  onClick={() => {
                    setSelectedComp(comp);
                    setRoleFilter(isTrioMode && isFirstPick ? myRole : null);
                    if (isTrioMode) {
                      setRecRoleTab(myRole);
                      setPartyTarget(isFirstPick ? 'self' : 'enemy');
                      setPhase('party_draft');
                    } else {
                      setPhase('draft');
                    }
                  }}
                  className={`w-full p-4 rounded-xl border text-left transition-all active:scale-98 ${comp.score > 0 ? 'bg-blue-950/40 border-blue-500/50' : 'bg-slate-800 border-slate-700'}`}
                >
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
          <button
            onClick={() => {
              setRoleFilter(isTrioMode && isFirstPick ? myRole : null);
              if (isTrioMode) {
                setRecRoleTab(myRole);
                setPartyTarget(isFirstPick ? 'self' : 'enemy');
                setPhase('party_draft');
              } else {
                setPhase('draft');
              }
            }}
            className="w-full bg-slate-700 hover:bg-slate-600 p-4 rounded-xl font-bold text-sm mt-2 shrink-0"
          >
            堅持原陣容 (不更改)
          </button>
        </div>
      )}

      {/* ================= 五排 / 冠軍賽：10 手輪流 Draft 選角 ================= */}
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

          <div className="flex justify-between items-center mb-2 bg-slate-800/40 p-2 rounded-lg border border-slate-800 text-xs text-slate-400 shrink-0 gap-2">
            <div className="truncate">核心體系: <span className="text-yellow-400 font-bold">{selectedComp ? selectedComp.comp_name : "尚未指定"}</span></div>
            <div className="shrink-0">進度: <span className="text-white font-mono">{currentTurn + 1}</span> / 10 手</div>
          </div>

          <h2 className={`text-center mb-2 font-bold text-lg tracking-wide px-4 py-1.5 rounded-xl bg-slate-950/40 border shrink-0 ${draftOrder[currentTurn] === 0 ? "text-blue-400 border-blue-500/20" : "text-red-400 border-red-500/20"}`}>
            {draftOrder[currentTurn] === 0 ? "🔵 輪到我方選擇" : "🔴 輪到敵方選擇"}
          </h2>

          <div className="flex gap-2 mb-2.5 shrink-0 items-start">
            <div className="flex-1 bg-blue-950/30 border border-blue-500/20 rounded-lg p-2 min-h-[64px]">
              <h3 className="text-[11px] font-bold text-blue-400 mb-1 border-b border-blue-500/20 pb-1 flex justify-between">
                <span>我方陣容</span><span>{ourPicks.length}/5</span>
              </h3>
              <div className="flex flex-wrap gap-1">
                {ourPicks.length === 0 ? <span className="text-[10px] text-slate-500">尚無選擇</span> :
                  ourPicks.map(p => (
                    <button key={p.id} onClick={() => removePick(p.id, true)} className="text-[11px] bg-blue-900/60 text-blue-100 px-1.5 py-0.5 rounded border border-blue-700/50 hover:bg-red-900/80 hover:border-red-500 hover:text-red-200 transition-colors group flex items-center gap-1">
                      {p.name} <span className="opacity-0 group-hover:opacity-100 transition-opacity">✕</span>
                    </button>
                  ))
                }
              </div>
            </div>

            <div className="flex-1 bg-red-950/20 border border-red-500/10 rounded-lg p-2 min-h-[64px]">
              <h3 className="text-[11px] font-bold text-red-400 mb-1 border-b border-red-500/10 pb-1 flex justify-between">
                <span>敵方陣容</span><span>{enemyPicks.length}/5</span>
              </h3>
              <div className="flex flex-wrap gap-1 mb-1.5">
                {enemyPicks.length === 0 ? <span className="text-[10px] text-slate-500">尚無選擇</span> :
                  enemyPicks.map(p => (
                    <button key={p.id} onClick={() => removePick(p.id, false)} className="text-[11px] bg-red-900/50 text-red-100 px-1.5 py-0.5 rounded border border-red-800/50 hover:bg-red-700 hover:border-red-400 transition-colors group flex items-center gap-1">
                      {p.name} <span className="opacity-0 group-hover:opacity-100 transition-opacity">✕</span>
                    </button>
                  ))
                }
              </div>

              {finalEnemyComp && (
                <div className="pt-1 border-t border-red-900/50">
                  <div className="text-[10px] bg-black/40 text-red-200 px-1.5 py-0.5 rounded border border-red-900/50 truncate">
                    ⚠️ 敵體系：<span className="font-bold text-red-300">{finalEnemyComp.comp_name}</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 我方回合即時 Top 4 推薦條（含逆剋敵方體系） */}
          {draftOrder[currentTurn] === 0 && draftRecommendedHeroes.length > 0 && (
            <div className="bg-slate-800/80 border border-yellow-500/30 rounded-xl p-2 mb-2 shrink-0">
              <div className="flex justify-between items-center mb-1">
                <span className="text-[11px] font-bold text-yellow-400">
                  💡 本手即時推薦 {finalEnemyComp ? '（已加入逆剋敵體系）' : ''}
                </span>
                <span className="text-[10px] text-slate-400">點擊直接選取</span>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {draftRecommendedHeroes.map(h => (
                  <button
                    key={h.id}
                    onClick={() => handlePick(h)}
                    className="bg-slate-900/80 hover:border-blue-400 border border-slate-700 rounded-lg p-1.5 text-center transition-all active:scale-95"
                  >
                    <div className="font-bold text-xs text-white truncate">{h.name}</div>
                    <div className="text-[9px] text-amber-300 truncate">{h.reasons[0] || h.roles[0]}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 5 路單選 Filter 列（我方與敵方選角皆可使用） */}
          {renderRoleFilterBar()}

          <div className="grid grid-cols-2 gap-3 overflow-y-auto pr-1 flex-1 pb-4">
            {HERO_DB
              .filter(h => !ourPicks.find(p => p.id === h.id) && !enemyPicks.find(e => e.id === h.id) && !bannedHeroes.find(b => b.id === h.id))
              .filter(h => !roleFilter || h.roles.includes(roleFilter))
              .map(h => {
                if (draftOrder[currentTurn] === 0) {
                  return scoreHeroForOurTeam(h, null);
                }
                // 敵方回合
                let score = 0;
                let reasons = [];
                const filledRoles = enemyPicks.map(p => p.roles[0]);
                if (h.trap) score -= 2000;
                if (h.roles.every(r => filledRoles.includes(r)) && enemyPicks.length > 0) {
                  score -= 1000;
                  reasons.push('路線重疊');
                }
                ourPicks.forEach(p => {
                  if (textContainsHero(h.countersText, p.name)) {
                    score += 120;
                    reasons.push(`完剋我方:${p.name}`);
                  }
                  if (textContainsHero(h.beCountedText, p.name)) {
                    score -= 120;
                    reasons.push(`被我方剋:${p.name}`);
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
                    {h.reasons.length > 0 ? h.reasons.slice(0, 3).map((r, idx) => (
                      <span key={idx} className={`text-[9px] font-medium px-1.5 py-0.5 rounded border ${
                        r.includes('路線重疊') || r.includes('被剋') ? 'bg-red-900/30 text-red-400 border-red-900/50' :
                        r.includes('逆剋') || r.includes('反制') ? 'bg-emerald-950/70 text-emerald-300 border-emerald-500/40' :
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
            {isPartyMode ? (
              <button
                onClick={() => setPhase('party_draft')}
                className="text-xs text-slate-300 hover:text-white bg-slate-800 px-3 py-1.5 rounded-lg border border-slate-700 flex items-center gap-1"
              >
                <ArrowLeft size={14} /> 返回補點英雄
              </button>
            ) : <div />}
            <span className="text-xs text-slate-400">
              {isPartyMode ? `${queueLabel}・${assignedRoles.join('/')}` : gameMode === 'tournament' ? '冠軍賽模式' : '排位賽・五排'}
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
                {ourPicks.length === 0 ? <span className="text-xs text-slate-500">未點選我方英雄</span> : ourPicks.map((p, i) => {
                  const partnerRoleTag = Object.keys(partnerHeroMap).find(r => partnerHeroMap[r] === p.id);
                  return (
                    <div key={i} className={`text-sm px-2.5 py-1.5 rounded border flex items-center gap-1.5 ${
                      p.id === myHeroId ? 'bg-yellow-500/15 border-yellow-400 text-yellow-200' : 'bg-slate-900/50 border-slate-800'
                    }`}>
                      {p.id === myHeroId && <span className="text-[9px] bg-yellow-500 text-slate-950 font-bold px-1 rounded">我</span>}
                      {p.id !== myHeroId && partnerRoleTag && <span className="text-[9px] bg-sky-400 text-slate-950 font-bold px-1 rounded">{partnerRoleTag}</span>}
                      <span className="font-bold">{p.name}</span>
                      <span className="text-[10px] text-blue-400">{p.roles[0]}</span>
                      {p.has_true_damage && <span className="text-[9px] bg-white/15 px-1 rounded">真傷</span>}
                    </div>
                  );
                })}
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

          {/* 單／雙／三排專屬：個人與小隊交戰指南 */}
          {isPartyMode && myHero && partyMatchupAnalysis && (
            <div className="bg-blue-950/30 border border-blue-400/40 p-4 rounded-xl text-left mb-6 shadow-lg">
              <h3 className="text-base font-bold text-blue-300 mb-3 flex items-center justify-between">
                <span>🎯 個人交戰指南：{myHero.name} ({myRole})</span>
                <span className="text-[10px] bg-blue-900/70 px-2 py-0.5 rounded">{myHero.damage_type}{myHero.has_true_damage ? '・含真傷' : ''}</span>
              </h3>

              <div className="space-y-2 text-xs leading-relaxed mb-3">
                {partyMatchupAnalysis.combatTips.map((tip, idx) => (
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

              {partyMatchupAnalysis.laneEnemies.length > 0 && (
                <div className="mt-3 bg-red-950/30 p-3 rounded-lg border border-red-800/40 text-xs space-y-1.5">
                  <div className="font-bold text-red-300">🔍 對位敵方弱點情資：</div>
                  {partyMatchupAnalysis.laneEnemies.map(e => (
                    <div key={e.id} className="text-slate-200">
                      <span className="font-bold text-red-200">{e.name}：</span>
                      {e.beCountedText ? `懼怕 ${e.beCountedText}` : '暫無特定弱點資料'}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 整體陣容戰略分析面板 */}
          <div className="bg-slate-800/60 border border-yellow-500/30 p-4 rounded-xl text-left mb-8 shadow-lg">
            <h3 className="text-lg font-bold text-yellow-400 mb-4 flex items-center gap-2">
              <BookOpen size={20} /> 整體陣容與對抗戰略
            </h3>

            {teamBalanceWarnings.length > 0 && (
              <div className="mb-4 bg-amber-950/40 border border-amber-500/30 p-3 rounded-lg text-xs space-y-1.5 text-amber-200">
                <div className="font-bold text-amber-400">⚡ 整體對抗與傷害結構建議：</div>
                {teamBalanceWarnings.map((w, i) => <div key={i}>• {w}</div>)}
              </div>
            )}

            {/* Part 1: 雙方體系優劣勢與擊破點 */}
            <div className="mb-5">
              <h4 className="text-sm font-bold text-slate-300 border-b border-slate-600 pb-1 mb-3">1. 雙方體系優劣勢與擊破點</h4>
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
                  {finalEnemyComp?.advantage_comp && <div className="text-amber-200 mb-2"><span className="font-bold block">⚠️ 敵方優勢（需提防）：</span>{finalEnemyComp.advantage_comp}</div>}
                  {finalEnemyComp?.disadvantage_comp && <div className="text-green-300"><span className="font-bold block">🎯 擊破敵方弱點：</span>{finalEnemyComp.disadvantage_comp}</div>}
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
