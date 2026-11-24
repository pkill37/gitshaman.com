---
curatedRepoId: soc-bootroms
owner: Zenofex
repo: SoC-BootROMs
revision: 9037397409e91bb9ec560bcc108695d066ce5681
guideId: soc-bootroms-guide
name: General Boot ROMs In The Mind
description: Build an evidence-based reading workflow for SoC ROM dumps, memory maps, symbols, and boot handoffs
defaultOpenIds:
  - ch1
---

# General Boot ROMs In The Mind

The SoC-BootROMs repository collects ROM dumps from chip families across vendors. Use this guide to organize evidence about boot before later firmware. The collection contains binary artifacts and supporting notes rather than a common source tree or buildable firmware project.

---
id: ch1
title: Chapter 1 — Identify the Artifact Before the Instructions
difficulty: beginner
learningGoals: ["Distinguish repository evidence from a general boot model.", "Record the identity and provenance of a ROM dump."]
fileRecommendations:
  readingOrder:
    - path: sony/README.md
      description: Example with chip identity, memory mapping, provenance, and hashes
      type: docs
    - path: sony
      description: Paired ROM images with supporting notes
      type: directory
    - path: mediatek
      description: Collection containing chip-specific dumps and acquisition notes
      type: directory
---

Boot ROM code runs before later firmware and often participates in selecting, loading, or authenticating the next image. Those are general roles to investigate. A filename alone does not prove which roles a given dump implements.

Start with [the Sony notes](sony/README.md) as an example of artifact documentation. Record the chip, processor core, byte order, mapped address, dump size, hash, and source. Preserve unknown fields as unknown. A SoC may contain distinct cores with different architectures and boot responsibilities.

The directory layout groups artifacts by vendor. It does not establish a shared instruction set, image format, or trust policy. Even within one vendor, chip revisions may change ROM behavior. Pin the repository revision and calculate a local hash before adding analysis annotations.

---
id: ch2
title: Chapter 2 — Map File Offsets to Processor Addresses
difficulty: intermediate
learningGoals: ["Separate a dump offset from an execution address.", "Validate architecture and mapping assumptions before tracing control flow."]
fileRecommendations:
  readingOrder:
    - path: sony/README.md
      description: Documented example of a ROM mapping and processor architecture
      type: docs
    - path: nxp
      description: Multiple SoC families that require separate hardware context
      type: directory
    - path: qualcomm/sm
      description: Main and auxiliary ROM artifacts whose core identity matters
      type: directory
---

A raw dump does not carry the metadata of an executable container. Establish the processor architecture, endianness, instruction mode, and mapped regions from chip documentation and acquisition notes before trusting disassembly.

For a contiguous dump, the working relationship is `address = mapped_base + file_offset`. Aliases, missing regions, or concatenated memory ranges require a richer map. Check the relationship against independent observations: branch targets, string references, vector entries, and documented register addresses.

Use the Sony example to see why the SoC's headline CPU is insufficient context. Its notes identify a standby core with its own instruction set and mapping. Apply that question to other artifacts: which core executed these bytes, and where did it see them?

Do not treat plausible instructions as proof of a correct import. Code, constants, padding, and tables may share a dump. Establish function boundaries through control-flow evidence and annotate uncertain regions before assigning behavior.

---
id: ch3
title: Chapter 3 — Use Symbols as Evidence
difficulty: intermediate
learningGoals: ["Pair a dump with the matching symbol artifact.", "Validate symbol names against bytes and references."]
fileRecommendations:
  readingOrder:
    - path: espressif
      description: ROM binaries paired with chip-specific symbol artifacts
      type: directory
    - path: espressif/esp32c3-rom.sym
      description: Companion symbol artifact for the ESP32-C3 ROM
      type: source
---

The [Espressif collection](espressif/) pairs ROM binaries with symbol artifacts. Match the chip and revision before importing names. Inspect the symbol file's format; a `.sym` suffix does not guarantee a plain-text address list.

Names provide hypotheses about function roles. Verify an address against the memory map and inspect callers, arguments, referenced data, and return behavior. A named crypto routine does not establish that every boot path invokes it or checks its result.

Keep imported names separate from names inferred during analysis. Record the source of each annotation and the evidence supporting it. When symbols and bytes disagree, revisit the mapping and revision match before changing the interpretation of the code.

Use a binary analysis tool for disassembly and symbol import. The site's file browser supports navigation through repository artifacts; a source-oriented text view does not replace a mapped binary workspace.

---
id: ch4
title: Chapter 4 — Reconstruct a Boot Decision
difficulty: advanced
learningGoals: ["Organize a boot trace around inputs and state transitions.", "Distinguish image parsing from authorization and execution."]
fileRecommendations:
  readingOrder:
    - path: amlogic
      description: Family of ROM dumps for bounded comparisons
      type: directory
    - path: rockchip
      description: Additional chip-specific artifacts for independent traces
      type: directory
    - path: ti
      description: Focused collection for a hardware-documented reading exercise
      type: directory
---

Choose one chip with supporting hardware documentation. Reconstruct its flow as a sequence of questions: what executes after reset, which boot inputs are sampled, where bytes come from, what checks run, and what state accompanies the final transfer of control?

Use these as analysis prompts rather than claims about every dump. A device may delegate initialization or verification to another processor, hardware engine, or later stage. Record that boundary when the trace leaves the artifact.

Separate header parsing, bounds checks, payload loading, authentication, and handoff. For each decision, record the controlling input and both outcomes. A reference to a verification routine is weaker evidence than a traced success check that dominates the branch into the next image.

Track failure and recovery paths alongside normal boot. Record what causes a retry, alternate source, recovery mode, or stop. State which conclusions follow from the bytes and which require hardware observations.

---
id: ch5
title: Chapter 5 — Compare Revisions Without Losing Context
difficulty: advanced
learningGoals: ["Separate byte differences from behavioral differences.", "Produce a reproducible record of a boot-ROM investigation."]
fileRecommendations:
  readingOrder:
    - path: sony/README.md
      description: Documented pair of related images with distinct hashes
      type: docs
    - path: amlogic
      description: Chip and revision names that require explicit comparison context
      type: directory
    - path: espressif
      description: Architecture and symbol variation within one vendor collection
      type: directory
---

Compare artifacts with known identities and mappings. Hash equality establishes byte identity; hash inequality establishes a difference, without explaining its significance. A byte diff may reflect changed constants, relocated code, padding, or a changed algorithm.

Match functions using control flow, constants, strings, and call relationships before assigning meaning to changed offsets. Verify the surrounding callers and failure behavior when a comparison suggests a changed boot policy. Do not transfer a conclusion between chip revisions on the strength of a similar filename.

Finish with a compact investigation record: repository revision, artifact hash, provenance, import settings, memory map, entry candidates, annotated boot decisions, and unresolved questions. Keep the original dump separate from derived analysis files. This record makes later comparisons reviewable and keeps observations distinct from assumptions.
