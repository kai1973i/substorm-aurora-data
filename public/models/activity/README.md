# Aktivitätsprognose |AL| (30/60 min) – experimentell

Dieses Verzeichnis enthält die vier eingefrorenen LightGBM-Gewichte und Metadaten der
experimentellen Aktivitätsampel „Aktivitätsprognose |AL| (30/60 min)“ in der Übersicht und
der ausführlichen Aktivitätskachel unter „Daten & Modelle“. Beide sind bis zur Absicherung
gegen den Live-Betrieb als experimentell gekennzeichnet; die Ampel verweist auf die
ausführliche Kachel.
Die Kachel zeigt je Horizont zwei Varianten in nT: **Mittel** (`tweedie15`) und **oberes
Quartil** (`quantile75_full`, α = 0,75). Sie ist kein amtlicher Alarm, kein Schnellstatus
und kein Ersatz für das 60-Minuten-Modell 3.0.0 oder das Polarlicht-Oval. Die Kachel zeigt
eine experimentelle vierstufige Aktivitätsanzeige auf Basis des H=60-Mittels: Grün unter
200 nT, Gelb 200 bis unter 300 nT, Orange 300 bis unter 500 nT, Rot ab 500 nT; Farbe immer
zusammen mit Stufe und Wert. Optional lassen sich in den Einstellungen lokale experimentelle
Hinweise einschalten (Standard aus, kein Push, kein neuer Dienst): wählbare Mindeststufe
(Standard Orange, auch Gelb oder Rot), höchstens einmal je Stufe und Episode, ein direkter
Sprung löst nur die höchste Stufe aus, zurückgesetzt unter 180 nT, nur bei geöffnetem,
sichtbarem Tab. Kein amtlicher Alarm, keine Wahrscheinlichkeit, keine Aussage zu
Polarlichtsichtbarkeit.

Die Dateien liegen unter `public/models/activity/`, damit der Next.js-Build für GitHub
Pages sie als statische Dateien übernimmt. Der Browser lädt sie mit der Übersicht, sobald
Live-Daten vorliegen, beim Öffnen von „Daten & Modelle“ oder beim Einschalten der optionalen
Aktivitätshinweise unter
`<basePath>/models/activity/` (`loadActivityModels` in
`src/lib/substorm-activity-models.ts`, Status in `src/lib/substorm-activity.ts`, Kachel
`src/components/ActivityForecastSection.tsx`). Die vier Gewichte umfassen etwa 7,8 MB.

## Dateien

| Datei | Inhalt |
| --- | --- |
| `lightgbm_h30_tweedie15.txt`, `lightgbm_h60_tweedie15.txt` | LightGBM-Booster, Mittelwert, Tweedie 1,5 |
| `lightgbm_h30_quantile75_full.txt`, `lightgbm_h60_quantile75_full.txt` | LightGBM-Booster, 75-%-Quantil (α = 0,75) |
| `live_models.json` | Schema v2: Feature-Reihenfolge, Links, H=60-Tail-Abbildung, Kennzahlen, Live-Domänenprüfung, Dateigrößen und SHA-256-Prüfsummen |

`live_models.json` enthält nur aggregierte Kennzahlen, keine Rohdaten, keine Labels und
keine lokalen Pfade. Größen und SHA-256-Prüfsummen der vier Booster stehen in
`live_models.json["files"]` und werden von `tests/substorm-activity.test.ts` geprüft.

## Modell und Ziel

- Ziel je Ausgabezeit `t` und Horizont H = 30 oder 60 min:
  `al_abs_5m = max(0, −Mittel(AL))` über `[t+H, t+H+5 min)`, 5-Minuten-UTC-Raster.
  Ziel, Validierung und Auswertung stammen ausschließlich aus AL/AE (OMNI). Kein Kp,
  kein OVATION und keine SuperMAG-Eingaben.
- Vier LightGBM-Modelle mit denselben 99 kausalen v2-Features und derselben Reihenfolge
  wie die v5-Onset-Modelle (`ONSET_FEATURE_COLUMNS`). Training 1995-01-01 06:00 bis
  2024-12-31 20:55 UTC, Early Stopping (20 Runden Geduld, maximal 300 Runden) auf der
  Validierung 2025-01-01 bis 2025-10-31 20:55 UTC.
- Links und Tail-Abbildung in der App:
  - `tweedie15`: LightGBM-Rohwert (Margin, Log-Skala) → `max(0, exp(raw))` nT. Nur für H=60
    folgt die monotone obere Hinge-Tail-Abbildung
    `p_cal = p_tweedie15 + β · max(0, p_tweedie15 − 200 nT)` mit β = 0,78256757
    (Fit auf dem Kalibrierfenster, Ziel Top-Dezil-Bias −8 %; keine Zeile wird auf 0
    geklemmt). H=30 `tweedie15` bleibt ohne Tail-Abbildung.
  - `quantile75_full`: LightGBM-Rohwert ist direkt nT (Identität) → `max(0, raw)` nT, ohne
    Tail-Abbildung für beide Horizonte.
- Kein Baseline-Modell. Die Hinge-Abbildung ersetzt die instabile affine Alt-Abbildung
  (41,6 % der Kalibrierzeilen auf 0 geklemmt). Sie macht den oberen Tail stabiler, hebt
  aber den Mittelwert bewusst an: Vorwärtsprüfung 4 Zeitblöcke β 0,664–0,739,
  Mittelwertbias +13,8 %, Top-Dezil-Bias −12,9 %, RMSE 110,2 nT; Kalibrierfenster
  +16,9 % / −8,0 %, RMSE 136,1 nT; Validierung +22,6 % / −1,5 %, RMSE 147,7 nT.
- Das chronologische Testfenster 2026-11-01 bis 2027-10-31 ist gesperrt und wurde nicht
  ausgewertet. Der Parser verweigert ein Manifest ohne gesperrtes, unausgewertetes
  Testfenster.

## Kennzahlen (Auszug)

| H | Variante | MAE Validierung | RMSE Validierung | Bias Validierung | MAE Kalibrierfenster | RMSE Kalibrierfenster | Bias Kalibrierfenster | Top-Dezil-Bias Kalibrierfenster |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 min | Mittel (`tweedie15`) | 68,8 nT | 108,2 nT | +2,5 % | 61,7 nT | 108,3 nT | +0,4 % | −24,3 % |
| 30 min | oberes Quartil (`quantile75_full`) | 85,2 nT | 127,7 nT | +30,1 % | 75,9 nT | 121,5 nT | +28,0 % | −6,0 % |
| 60 min | Mittel (`tweedie15`) + Hinge-Tail | 92,2 nT | 147,7 nT | +22,6 % | 78,4 nT | 136,1 nT | +16,9 % | −8,0 % |
| 60 min | oberes Quartil (`quantile75_full`) | 95,9 nT | 138,8 nT | +33,3 % | 84,0 nT | 131,0 nT | +30,2 % | −11,9 % |

Top-Dezil-Schwelle aus dem Training: p90 = 299,8 nT; Top-1-%-Schwelle: p99 = 686,6 nT.
Die H=60-Mittelwerte enthalten die Hinge-Tail-Abbildung; die übrigen Zeilen sind roh.
Die Hinge-Abbildung senkt den Top-Dezil-Bias am H=60-Mittel auf −8,0 % im
Kalibrierfenster, erkauft das aber mit positivem Mittelwertbias (+16,9 % Kalibrierung,
+22,6 % Validierung, +13,8 % Vorwärtsprüfung, +10,6 % auf der Live-Domäne). Das obere
Quartil liegt im Mittel systematisch über der beobachteten Aktivität und ist kein fester
Grenzwert.

## Live-Pipeline und Gates

Die Kachel nutzt die 1-Minuten-Rohdaten der aktiven SWPC-Quelle aus der v5-Onset-Pipeline
(SOLAR-1 primär, ACE nur als Backup, Quellen nie gemischt; DSCOVR und IMAP nie verwendet).
Die kausale L1→Erde-Verschiebung (`floor_minute(obs + 1.410.000 km / speed)`, 150–2200 km/s,
Lag ≤ 180 min) und die 99 Features sind mit v5 identisch. Die Ausgabezeit ist die jüngste
aktive Beobachtungsminute + 1 Minute (Erdzeit), nie die Browseruhr.

Keine Werte erscheinen bei einem Datenalter über 15 Minuten oder wenn im 120-Minuten-Fenster
weniger als 50 % Rohabdeckung bzw. weniger als 50 % gültige IMF- oder Plasma-Minuten
vorliegen. Fehlende Modellgewichte, fehlende Live-Daten oder unvollständige Eingaben ergeben
„Keine Aussage“.

## Live-Domänenprüfung

Trainingsdaten sind 5-Minuten-UTC-OMNI, die Live-Eingaben sind 1-Minuten-SWPC-Rohdaten.
Die Lücke wurde auf dem Entwicklungszeitraum 2025-01-01 bis 2026-10-31 20:55 UTC mit
archivierten SWPC-ACE-1-Minuten-Daten (NASA-CCMC-Archiv) gegen OMNI geprüft; das
gesperrte Testfenster 2026-11-01 bis 2027-10-31 wurde nicht geladen oder ausgewertet.

- Gates: 99,99 % der 192.636 Ausgabezeiten bestanden; 192.578 Gate-Zeiten mit OMNI-Paarzeile
  ausgewertet. Rohabdeckung 120 min im Mittel 76,4 %, da die 1-Minuten-ACE-Geschwindigkeit
  bei der ganzzahligen L1-Minutenverschiebung Ankunftsminuten doppelt oder auslässt;
  `*_last`-Merkmale fehlen dadurch in 23,5 % der Zeiten.
- Merkmalsdrift: Korrelation live vs. OMNI Median 0,883 (5-%-Quantil 0,028); am stärksten
  betroffen sind Abdeckungs-/Füllmerkmale sowie Dichte, Druck und Uhrwinkel.
- H=60-Mittel roh ohne Tail-Abbildung live: Bias −6,3 %, MAE 72,5 nT, RMSE 120,9 nT,
  Top-Dezil-Bias −32,5 % (OMNI auf denselben Zeilen: +0,8 %, 72,3 nT, 117,8 nT, −29,0 %;
  RMSE +2,6 %). Mit Hinge-Tail-Abbildung live: Bias +10,6 %, MAE 82,8 nT, RMSE 141,1 nT,
  Top-Dezil-Bias −10,3 %.
- H=30-Mittel live: Bias −7,4 %, MAE 64,4 nT, RMSE 109,8 nT, Top-Dezil-Bias −27,1 %
  (OMNI: +1,4 %, 64,9 nT, 108,2 nT, −21,9 %; RMSE +1,4 %).
- Urteil: bestanden mit Grenzen. Die Live-Domäne ist begrenzt und geprüft; die Prüfung
  nutzt ACE als Proxy, weil SOLAR-1 nicht über den Zeitraum archiviert ist. Sie ersetzt
  keine SOLAR-1-Prüfung und öffnet das Testfenster nicht.
