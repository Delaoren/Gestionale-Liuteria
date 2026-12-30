/**
 * Modulo Controllo Climatico PID + Isteresi Avanzata & Stima Stabilizzazione Igroscopica
 * Per Atelier Liuteria De Lorenzi (App Laboratorio)
 */
(function (root) {
    "use strict";

    const DEFAULT_PID_CONFIG = {
        targetHumidity: 50.0,
        targetTemp: 21.5,
        hysteresisBand: 1.5,      // ±% RH di banda morta per evitare pendolamento
        minSwitchMinutes: 5,      // tempo minimo tra cambi stato attuatore
        kp: 4.5,
        ki: 0.35,
        kd: 12.0,
        maxSlewPerStep: 15.0      // limite massimo variazione uscita % per ciclo
    };

    const DEFAULT_WOOD_MONITOR = {
        woodType: "tavola",       // "tavola" | "blocco"
        label: "Tavola Armonica Abete Val di Fiemme",
        thicknessMm: 4.0,
        targetEmc: 8.8,
        toleranceEmc: 0.2,        // ±0.2% EMC = stabilità igroscopica reale
        samples: [
            // Campioni di esempio iniziali (modificabili/azzerabili dall'utente)
        ]
    };

    function getSettingsRoot() {
        if (!root.atelierDB || !root.atelierDB.data) return null;
        if (!root.atelierDB.data.settings) root.atelierDB.data.settings = {};
        return root.atelierDB.data.settings;
    }

    function getPidConfig() {
        const settings = getSettingsRoot();
        const saved = settings && settings.climatePid ? settings.climatePid : {};
        return { ...DEFAULT_PID_CONFIG, ...saved };
    }

    function savePidConfig(partial) {
        const settings = getSettingsRoot();
        if (!settings) return getPidConfig();
        settings.climatePid = { ...getPidConfig(), ...partial, updatedAt: new Date().toISOString() };
        if (root.atelierDB && typeof root.atelierDB.saveData === "function") {
            root.atelierDB.saveData();
        }
        return settings.climatePid;
    }

    function getWoodMonitor() {
        const settings = getSettingsRoot();
        const saved = settings && settings.woodStabilityMonitor ? settings.woodStabilityMonitor : {};
        const merged = { ...DEFAULT_WOOD_MONITOR, ...saved };
        if (!Array.isArray(merged.samples)) merged.samples = [];
        return merged;
    }

    function saveWoodMonitor(partial) {
        const settings = getSettingsRoot();
        if (!settings) return getWoodMonitor();
        settings.woodStabilityMonitor = { ...getWoodMonitor(), ...partial, updatedAt: new Date().toISOString() };
        if (root.atelierDB && typeof root.atelierDB.saveData === "function") {
            root.atelierDB.saveData();
        }
        return settings.woodStabilityMonitor;
    }

    // Stato interno runtime del controllore PID
    const pidState = {
        integral: 0,
        prevHumidity: null,
        prevTimestampMs: null,
        lastOutput: 0,
        actuatorMode: "STABILE", // "UMIDIFICAZIONE" | "DEUMIDIFICAZIONE" | "STABILE"
        lastSwitchMs: 0,
        lastResult: null
    };

    function clamp(val, min, max) {
        return Math.max(min, Math.min(max, val));
    }

    /**
     * Esegue uno step dell'algoritmo PID + Isteresi Avanzata sull'umidità relativa.
     * - Banda morta simmetrica con isteresi per evitare accensioni/spegnimenti continui.
     * - Anti-windup sull'integrale.
     * - Termine derivativo calcolato sulla misura (derivative-on-measurement) per frenare sbalzi repentini.
     * - Slew-rate limiter sull'uscita finale.
     */
    function stepPidController(currentHumidity, currentTemp, timestampMs) {
        const cfg = getPidConfig();
        const now = timestampMs || Date.now();
        const rh = parseFloat(currentHumidity);
        if (!Number.isFinite(rh)) return pidState.lastResult;

        const dtHours = pidState.prevTimestampMs
            ? Math.max(1 / 3600, Math.min(2.0, (now - pidState.prevTimestampMs) / 3600000))
            : (1 / 120); // ~30s default

        const error = cfg.targetHumidity - rh;
        const absError = Math.abs(error);

        // Derivata climatica d(RH)/dt in % RH / ora (filtrata)
        let dRhDtPerHour = 0;
        if (pidState.prevHumidity !== null && pidState.prevTimestampMs !== null) {
            const rawSlope = (rh - pidState.prevHumidity) / dtHours;
            const prevSlope = pidState.lastResult ? pidState.lastResult.dRhDtPerHour : rawSlope;
            dRhDtPerHour = prevSlope * 0.6 + rawSlope * 0.4;
        }

        // Anti-windup: integra solo se non siamo già saturi nella stessa direzione
        const nextIntegral = clamp(pidState.integral + error * dtHours, -25, 25);
        const pTerm = cfg.kp * error;
        const iTerm = cfg.ki * nextIntegral;
        // Derivative-on-measurement: frena le variazioni rapide di RH
        const dTerm = -cfg.kd * (dRhDtPerHour / 10);

        let rawOutput = clamp(pTerm + iTerm + dTerm, -100, 100);

        // Logica di isteresi avanzata con tempo minimo di commutazione
        const halfBand = Math.max(0.2, cfg.hysteresisBand);
        const minSwitchMs = Math.max(0, cfg.minSwitchMinutes) * 60000;
        const canSwitch = (now - pidState.lastSwitchMs) >= minSwitchMs || pidState.lastSwitchMs === 0;

        let nextMode = pidState.actuatorMode;
        if (pidState.actuatorMode === "STABILE") {
            if (error > halfBand && canSwitch) nextMode = "UMIDIFICAZIONE";
            else if (error < -halfBand && canSwitch) nextMode = "DEUMIDIFICAZIONE";
        } else if (pidState.actuatorMode === "UMIDIFICAZIONE") {
            // Spegni solo quando supera il setpoint + metà isteresi interna (0.25 * band)
            if (error <= -(halfBand * 0.25) && canSwitch) {
                nextMode = error < -halfBand ? "DEUMIDIFICAZIONE" : "STABILE";
            }
        } else if (pidState.actuatorMode === "DEUMIDIFICAZIONE") {
            if (error >= (halfBand * 0.25) && canSwitch) {
                nextMode = error > halfBand ? "UMIDIFICAZIONE" : "STABILE";
            }
        }

        if (nextMode !== pidState.actuatorMode) {
            pidState.actuatorMode = nextMode;
            pidState.lastSwitchMs = now;
        }

        if (pidState.actuatorMode === "STABILE") {
            rawOutput = 0;
        } else {
            pidState.integral = nextIntegral;
        }

        // Slew-rate limiter per evitare sbalzi repentini dell'attuatore
        const maxDelta = Math.max(1, cfg.maxSlewPerStep);
        const deltaOut = clamp(rawOutput - pidState.lastOutput, -maxDelta, maxDelta);
        const smoothOutput = Math.round((pidState.lastOutput + deltaOut) * 10) / 10;

        pidState.prevHumidity = rh;
        pidState.prevTimestampMs = now;
        pidState.lastOutput = smoothOutput;

        const rapidDriftAlert = Math.abs(dRhDtPerHour) >= 1.5;

        pidState.lastResult = {
            timestamp: now,
            humidity: rh,
            temp: parseFloat(currentTemp) || cfg.targetTemp,
            targetHumidity: cfg.targetHumidity,
            error: Math.round(error * 100) / 100,
            absError: Math.round(absError * 100) / 100,
            hysteresisBand: halfBand,
            pTerm: Math.round(pTerm * 100) / 100,
            iTerm: Math.round(iTerm * 100) / 100,
            dTerm: Math.round(dTerm * 100) / 100,
            outputPct: smoothOutput,
            actuatorMode: pidState.actuatorMode,
            dRhDtPerHour: Math.round(dRhDtPerHour * 100) / 100,
            rapidDriftAlert,
            inDeadband: pidState.actuatorMode === "STABILE"
        };
        return pidState.lastResult;
    }

    /**
     * Regressione lineare su coppie (tGiorni, emc) per stimare la derivata d(EMC)/dt in %/giorno.
     */
    function computeLinearDerivative(points) {
        if (!Array.isArray(points) || points.length < 2) return null;
        const sorted = [...points].sort((a, b) => a.tDays - b.tDays);
        const n = sorted.length;
        let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
        for (let i = 0; i < n; i++) {
            sumX += sorted[i].tDays;
            sumY += sorted[i].emc;
            sumXY += sorted[i].tDays * sorted[i].emc;
            sumXX += sorted[i].tDays * sorted[i].tDays;
        }
        const denom = n * sumXX - sumX * sumX;
        if (Math.abs(denom) < 1e-9) return 0;
        return (n * sumXY - sumX * sumY) / denom;
    }

    /**
     * Stima il tempo di stabilizzazione igroscopica (in giorni) per una tavola armonica o un blocco:
     * 1. Usa la derivata reale d(EMC)/dt dalle misurazioni registrate (se >= 2 campioni).
     * 2. Integra con il modello diffusivo di Fick (scala con spessore^2: tavola ~4mm vs blocco ~40mm).
     */
    function estimateWoodStabilization(monitorCfg, ambientEmc) {
        const cfg = monitorCfg || getWoodMonitor();
        const targetEmc = Number.isFinite(parseFloat(cfg.targetEmc)) ? parseFloat(cfg.targetEmc) : (parseFloat(ambientEmc) || 8.8);
        const tolerance = Math.max(0.05, parseFloat(cfg.toleranceEmc) || 0.2);
        const thickness = Math.max(1, parseFloat(cfg.thicknessMm) || (cfg.woodType === "blocco" ? 40 : 4));

        const validSamples = (cfg.samples || [])
            .map(s => ({
                tDays: new Date(s.date).getTime() / 86400000,
                emc: parseFloat(s.emc),
                date: s.date
            }))
            .filter(s => Number.isFinite(s.tDays) && Number.isFinite(s.emc))
            .sort((a, b) => a.tDays - b.tDays);

        const currentEmc = validSamples.length > 0
            ? validSamples[validSamples.length - 1].emc
            : (parseFloat(ambientEmc) || targetEmc);

        const deltaEmc = currentEmc - targetEmc;
        const absDelta = Math.abs(deltaEmc);

        // Costante diffusiva di riferimento (legge di Fick: tau proporzionale a spessore^2)
        // Per una tavola di 4mm, tau ~ 2.2 giorni; per un blocco di 40mm, tau ~ 22-35 giorni (con scambio su 4/6 facce)
        const refTauDays = cfg.woodType === "blocco"
            ? Math.max(6, 0.022 * thickness * thickness)
            : Math.max(1.2, 0.14 * thickness * thickness);
        const theoreticalK = 1 / refTauDays;

        let derivativePerDay = null;
        let usedModel = "Modello Diffusivo (Fick)";
        let estimatedDays = 0;
        let stabilityStatus = "STABILE";
        let statusBadge = "badge-success";

        if (validSamples.length >= 2) {
            derivativePerDay = computeLinearDerivative(validSamples);
        } else if (root.haService && Array.isArray(root.haService.history) && root.haService.history.length >= 2) {
            // Fallback su derivata ambientale recente
            const envPts = root.haService.history
                .filter(h => Number.isFinite(h.timestampMs) && Number.isFinite(h.emc))
                .map(h => ({ tDays: h.timestampMs / 86400000, emc: h.emc }));
            if (envPts.length >= 2) {
                derivativePerDay = computeLinearDerivative(envPts);
                usedModel = "Derivata Telemetria Bottega + Fick";
            }
        }

        if (absDelta <= tolerance && (derivativePerDay === null || Math.abs(derivativePerDay) < 0.05)) {
            estimatedDays = 0;
            stabilityStatus = "STABILE (Equilibrio Raggiunto)";
            statusBadge = "badge-success";
        } else if (derivativePerDay !== null && Math.abs(derivativePerDay) > 0.002 && (derivativePerDay * deltaEmc) < 0) {
            // Convergenza reale osservata: dM/dt ha segno opposto a (M - M_eq)
            usedModel = "Derivata Reale Misurata (Fick)";
            const effectiveK = Math.abs(derivativePerDay) / Math.max(absDelta, tolerance);
            estimatedDays = Math.log(Math.max(absDelta, tolerance) / tolerance) / effectiveK;
            estimatedDays = Math.min(365, Math.max(0.1, estimatedDays));
            stabilityStatus = "IN CONVERGENZA";
            statusBadge = "badge-info";
        } else {
            // Nessuna convergenza netta misurata o deriva opposta -> usa modello Fick dallo spessore
            if (derivativePerDay !== null && (derivativePerDay * deltaEmc) > 0.01) {
                stabilityStatus = "DERIVA OPPOSTA (Clima Instabile)";
                statusBadge = "badge-danger";
            } else {
                stabilityStatus = "ACCLIMATAZIONE STIMATA";
                statusBadge = "badge-warning";
            }
            estimatedDays = absDelta > tolerance
                ? Math.log(absDelta / tolerance) / theoreticalK
                : 0;
            estimatedDays = Math.min(365, Math.max(0, estimatedDays));
        }

        return {
            woodType: cfg.woodType,
            label: cfg.label,
            thicknessMm: thickness,
            currentEmc: Math.round(currentEmc * 100) / 100,
            targetEmc: Math.round(targetEmc * 100) / 100,
            deltaEmc: Math.round(deltaEmc * 100) / 100,
            toleranceEmc: tolerance,
            derivativePerDay: derivativePerDay !== null ? Math.round(derivativePerDay * 1000) / 1000 : null,
            estimatedDays: Math.round(estimatedDays * 10) / 10,
            stabilityStatus,
            statusBadge,
            usedModel,
            sampleCount: validSamples.length
        };
    }

    root.AtelierClimateControl = {
        DEFAULT_PID_CONFIG,
        DEFAULT_WOOD_MONITOR,
        getPidConfig,
        savePidConfig,
        getWoodMonitor,
        saveWoodMonitor,
        stepPidController,
        estimateWoodStabilization,
        getLastPidState: () => pidState.lastResult
    };
})(typeof window !== "undefined" ? window : globalThis);
