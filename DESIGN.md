---
name: proxyloom
description: Ingestion pipeline for public healthcare provider data with measured accuracy.
---

<!-- SEED: established with the user before implementation; re-run /impeccable document once there's code to capture the actual tokens and components. -->
<!-- The visual world has not been chosen yet. Rules marked "proposed" are drafts to confirm in /impeccable shape. -->

# Design System: proxyloom

## Overview

proxyloom's visual surfaces are the README and, if it ships, an accuracy report page. They present numbers: completeness, field accuracy, freshness, and proxy metrics. The design serves reading those numbers correctly. The visual world is [to be resolved during implementation]; when a report page ships, it reuses the teleward tokens so both products read as one family.

**The Number Rule (proposed).** Every chart shows its values as text too, with units and the date of the run.

## Colors

Neutral surfaces with one data accent; pass/fail thresholds use semantic status tokens and are also labelled in text. Values: [to be resolved during implementation].

## Typography

Tabular numerals for every metric. Pairing: [to be resolved during implementation].

## Layout

Proposed: tables before charts. The README table is the primary artifact, and a chart only adds a trend over runs.

## Do's and Don'ts

### Do:

- Show the Source and its licence attribution next to the data (NRPZS CC BY 4.0, EMA source acknowledgement).

### Don't:

- Don't show accuracy numbers before accuracy-eval has produced them.
