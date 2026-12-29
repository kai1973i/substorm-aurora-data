# Substurm-Aurora – Daten

Daten, Modelle, Trainings-, Validierungs- und Betriebsskripte für die Substurm-Vorhersage.
Dieses Repository ist die Quelle für die Datenstände der PWA
[kai1973i/substorm-aurora-app](https://github.com/kai1973i/substorm-aurora-app).

- **PWA-URL:** https://kai1973i.github.io/substorm-aurora-app/
- **Live-Quellenpolitik:** SOLAR-1 primär; IMAP-Backup füllt fehlende SOLAR-1-Minuten/Bins und ist gekennzeichnet; ACE als letzter Rückfall; DSCOVR wird verworfen.
- **Neue URL und 32-Tage-Beobachtung:** [Issue #2](https://github.com/kai1973i/substorm-aurora-app/issues/2)
- **Quell-Repository (seit 2026-12-28 archiviert, Inhalt unverändert):** [kai1973i/substorm-aurora-forecast](https://github.com/kai1973i/substorm-aurora-forecast), Stand `79940df`
- **Gemeinsames Projekt:** [Substurm-Aurora: Daten-Repo und PWA-Repo](https://github.com/users/kai1973i/projects/9)
- **Rolle:** Quelle für den gemeinsamen Kern, Modelle, Daten, Log-Archive und Prüfberichte. Kein Pages-Deploy und kein Schreibzugriff auf die PWA.

## Aufbau

- `src/lib/`: gemeinsamer Kern als Quelle. Die PWA bekommt eine gepinnte Kopie mit Prüfsummen (siehe `core-manifest.json`).
  - `windmi.ts`, `auroral-oval.ts`, `probabilistic.ts`, `probabilistic-model.json`, `probabilistic-model-sml.json`
  - `live-source.ts`, `live.ts`, `ground-substorm.ts`, `positive-bay.ts`, `holdout-guard.ts`, `public-verification-error.ts`
  - `substorm-onset-features.ts`, `substorm-onset-models.ts`, `substorm-onset.ts`, `substorm-onset-archive.ts`, `substorm-onset-verification.ts`
  - `substorm-activity-models.ts`, `substorm-activity.ts`, `substorm-activity-archive.ts`, `substorm-activity-verification.ts`, `substorm-activity-watch.ts`
- `scripts/`: Trainings-, Validierungs-, Datenbau- und Betriebsskripte.
  - Log und Prüfung: `live-forecast-log.mts`, `onset-forecast-log.mts`, `activity-forecast-log.mts`, `evaluate-live-log.mts`, `evaluate-onset-log.mts`, `evaluate-activity-log.mts`
  - Validierung: `validate-live-source.mts`, `validate-live.mjs`, `validate-ground-substorm.mts`, `check-oval-ovation.mjs`, `check-oval-satellite.mts`, `check-oval-satellite-all.mts`, `convert-oval-satellite-coords.mjs`
  - Training und Datenbau: `train-probabilistic.mjs`, `train-probabilistic-long.mjs`, `build-onset-holdout.mjs`, `build-places.mjs`, `build-storm-replay.mts`, `fetch-omni-ace.mts`, `fetch-supermag.mjs`, `download-magnetometer-history.mts`
  - Vergleiche: `compare-magnetometer-index.mts`, `compare-sml-al.mjs`, `compare-supermag.mts`, `compare-supermag-phase2.mts`
  - Hilfsdateien: `scripts/lib/nc4-mini.ts`, `scripts/lib/legacy-live-pipeline.ts`, `scripts/lib/oval-satellite-data.mjs`, `scripts/lib/release-manifest.ts`, `scripts/aacgm_to_cgm.c`, `scripts/lib/aacgm_mlt_fast.c`
- `public/models/`: Modellartefakte und Manifeste für Onset (6 Booster) und Aktivität (4 Booster).
- `public/data/`: PWA-Daten, reine Berichte, Sturmarchiv und die drei täglich aktualisierten Prüfdateien. Die Stationsdaten des Breitengrad-Rings stehen als Daten in `public/data/ground-ring-stations.json` (historischer Ring 2016 und Live-Ring mit Quellen und Reserve); der Live-Abruf und die Anzeige liegen in der PWA.
- `.github/workflows/`: `live-check.yml`, `onset-check.yml`, `activity-check.yml`, `validate.yml`, `release.yml`.
- `tests/`: Daten-, Sperr-, Datenschutz-, Manifest- und Vertragstests.
- `core-manifest.json`: Liste des gemeinsamen Kerns mit Pfad, Größe und SHA-256.
- `release-manifest.json`: gepinnter Datenstand mit Tag, Daten-Commit, Kern, PWA-Daten, Vertragsschemas und Testfenster.
- `VALIDATION.md`: Herkunft, Methodik und Validierung der Daten und Modelle.

Die PWA-Skripte `bump-version.mts`, `generate-pwa-icons.mjs`, `build-cgm-grid.mts` und `gem-metrics.mts` liegen nicht hier, sondern im PWA-Repo.

## Daten für die PWA

**Fester PWA-Einbaustand (im Release-Manifest):**

- `public/models/` (Onset- und Aktivitätsmodelle samt Manifesten und README)
- `public/data/storms/` (Index und Sturmdateien)
- `public/data/places.json`, `gem-2000-10.json`, `onset-holdout.json`, `activity-check.json`
- `public/data/validation-model.json`, `validation-oval-satellite-all.json`, `validation-ground-substorm.json`, `ground-ring-stations.json`

**Täglich aktualisiert, Laufzeitabruf mit Einbaustand als Rückfall (nicht im Release-Manifest):**

- `public/data/onset-verification.json`
- `public/data/activity-verification.json`
- `public/data/validation-live-operational.json`

Die PWA lädt sie unter `https://raw.githubusercontent.com/kai1973i/substorm-aurora-data/main/public/data/<datei>.json`.
Sie sind veränderlich und werden von den Workflows auf `main` überschrieben. Darum stehen sie nicht im unveränderlichen Release-Manifest.

**Nur im Daten-Repo (reine Berichte):**

- `validation-live.json`, `validation-live-source.json`, `validation-magnetometer-index.json`, `validation-oval-live.json`, `validation-oval-satellite.json`, `validation-oval-satellite-cgm.json`, `validation-sml-model.json`, `validation-supermag.json`, `validation-supermag-phase2.json`

**Archive für die PWA (Raw-URLs):**

- Onset-Archiv: `https://raw.githubusercontent.com/kai1973i/substorm-aurora-data/onset-log/onset_history.json`
- Aktivitätsarchiv: `https://raw.githubusercontent.com/kai1973i/substorm-aurora-data/activity-log/activity_history.json`
- Beide Archive enthalten optionale Backup-Kennzeichen `imap`/`ace`, wenn IMAP oder ACE bei der Ausgabe Lücken von SOLAR-1 gefüllt haben.
- Live-Log: Branch `live-log`, Datei `live_predictions.jsonl` (nur Datenquelle, nicht direkt in der PWA)

Die Konstanten in `src/lib/substorm-onset-archive.ts` und `src/lib/substorm-activity-archive.ts` zeigen auf dieses Daten-Repo.

## Tests und Typprüfung

```bash
npm ci
npm test                 # node --experimental-strip-types --test tests/*.test.ts
npx tsc --noEmit
npm run release:verify   # prüft core-manifest.json, release-manifest.json und alle Hashes
```

Die Tests prüfen:

1. Kern-Manifest: alle Dateien vorhanden, Hashes und Größen stimmen.
2. Release-Manifest: nur erlaubte PWA-Dateien, keine reinen Berichte, keine täglichen Prüfdateien, Hashes stimmen.
3. Testfenster: Guard-Konstanten und Laufzeitschutz vor Abrufen; `evaluate-onset-log` und `evaluate-activity-log` schreiben `test_locked` ohne OMNI-Abruf.
4. Datenschutz/Form: keine lokalen absoluten Pfade in `public/**/*.json`, keine Rohdateien (`omni_min*.asc`), keine lokalen Pfade in öffentlichen Fehlermeldungen.
5. Breitengrad-Ring: Stationskatalog (historischer Ring 2016, Live-Ring mit 5 BGS- und 4 NRCan-Stationen, Reserve FCC02) und Onset-Bestätigung durch mindestens zwei abfallende Stationen.
6. Vertragsschemas: `live-source-validation/2`, `onset-archive/1`, `activity-archive/1`, `onset-live-verification/1`, `activity-verification/1`, `activity_horizon_live_models_v2`.
7. Log-Betrieb: 15-Minuten-Takt, 32 Tage Aufbewahrung, nur Schreibzugriff auf die Daten des eigenen Repos.

## Workflows

- `live-check.yml`: Protokolliert alle 15 Minuten die Live-Prognose auf dem Branch `live-log`; wertet einmal täglich gegen OMNI-AL aus und schreibt `public/data/validation-live-operational.json` auf `main`.
- `onset-check.yml`: Branch `onset-log` (`onset_history.json`), tägliche Auswertung gegen OMNI-AL, schreibt `public/data/onset-verification.json`.
- `activity-check.yml`: Branch `activity-log` (`activity_history.json`), tägliche Auswertung gegen OMNI-AL/AE, schreibt `public/data/activity-verification.json`.
- `validate.yml`: Tests, Typprüfung und Manifestprüfung bei Push auf `main` und bei Pull Requests.
- `release.yml`: manueller Release-Lauf mit Tag `data-JJJJ.MM.TT`; führt Tests und Typprüfung aus, schreibt die Manifeste, committet sie, setzt den Tag, pusht und legt ein GitHub-Release an.

Kein Workflow löst einen Pages-Deploy aus. Kein Workflow schreibt in das PWA-Repo. Die alten Workflows im Quell-Repository bleiben unabhängig davon aktiv.

## Release erstellen

```bash
# Workflow in GitHub starten: Actions -> Data release -> Run workflow -> Tag z. B. data-2026.12.28
# Oder lokal vorbereiten:
npm run release:prepare -- --tag data-2026.12.28
npm run release:verify
git add core-manifest.json release-manifest.json
git commit -m "Datenstand data-2026.12.28"
git tag -a data-2026.12.28 -m "Datenstand data-2026.12.28"
```

Ein Release-Tag benennt einen bewussten Datenstand, nicht jeden Workflow-Lauf. Die PWA pinnt einen solchen Tag und prüft die Dateien gegen `release-manifest.json`.

## Datenquellen und Caches

Rohdaten und Caches liegen nur in temporären Verzeichnissen (Standard `/tmp`), nicht im Repository. Die Skripte nutzen NOAA SWPC, NASA Solarsoft, CDAWeb HAPI, WDC Kyoto HAPI, GFZ Potsdam, NCEI SPOT, FMI, INTERMAGNET, BGS GIN, SuperMAG, UK Polar Data Centre und GeoNames. Keine Schlüssel, keine Secrets.

## Regeln

- Das Quell-Repository `kai1973i/substorm-aurora-forecast` ist archiviert und wird nicht mehr geändert. Die Log-Branches wurden vor der Archivierung kopiert und werden hier fortgeführt.
- Das Testfenster `2026-11-01T00:00:00Z..2027-10-31T23:00:00Z` ist gesperrt. Abrufende Skripte, die dynamische Zeiträume oder Jahre verarbeiten, prüfen die Sperre vor dem ersten Abruf. Trainings- und Vergleichsskripte nutzen feste Jahre vor dem Testfenster.
- Öffentliche JSON-Dateien enthalten keine lokalen Pfade und keine Rohlabels im Sinne von Rohdateien (`omni_min*.asc`).
- Keine Secrets in Dateien, Befehlen oder Antworten.
