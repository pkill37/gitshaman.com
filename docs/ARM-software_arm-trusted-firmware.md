---
curatedRepoId: trusted-firmware-a
owner: ARM-software
repo: arm-trusted-firmware
revision: 4ec2948fe3f65dba2f19e691e702f7de2949179c
guideId: trusted-firmware-a-guide
name: TrustedFirmware-A In The Mind
description: Trace the AArch64 boot chain, image authentication, EL3 runtime services, and platform policy
defaultOpenIds:
  - ch1
---

# TrustedFirmware-A In The Mind

Trusted Firmware-A (TF-A) establishes the execution environment beneath an Arm application processor's operating system. This guide follows the v2.12.0 source baseline through boot, authentication, and the firmware services that remain after the OS starts.

---
id: ch1
title: Chapter 1 — Place TF-A in the Boot Chain
difficulty: beginner
learningGoals: ["Distinguish boot stages from exception levels.", "Explain why EL3 firmware remains resident after boot."]
fileRecommendations:
  readingOrder:
    - path: readme.rst
      description: Project scope and supported architectural features
      type: docs
    - path: docs/design/firmware-design.rst
      description: Reference boot sequence and stage responsibilities
      type: docs
    - path: bl31/bl31_main.c
      description: Initialization of the resident EL3 runtime
      type: source
---

Start with two questions: which image is executing, and at which exception level? A boot stage names a firmware role. An exception level names processor privilege. Their numbers do not form a shared sequence.

In the reference AArch64 flow, BL1 starts trusted boot, BL2 loads later images, and BL31 provides the EL3 runtime. BL32 is an optional secure payload, such as a trusted OS. BL33 is non-secure firmware, often a bootloader that starts the operating system. These roles describe a reference flow; a platform may supply its own initial loader or enter TF-A at a later stage.

After handoff, BL31 still handles requests that need EL3 authority. Power management and transitions between security states outlive the initial loading of images. Read [the firmware design](docs/design/firmware-design.rst) before following [BL31 initialization](bl31/bl31_main.c).

Keep this guide's AArch64 scope explicit. The AArch32 flow assigns runtime responsibilities to different images, and Realm Management Extension configurations add further boundaries. Establish the selected architecture and build options before applying this model to a device.

---
id: ch2
title: Chapter 2 — Follow Entry, Loading, and Handoff
difficulty: intermediate
learningGoals: ["Trace the transition from assembly entry to stage initialization.", "Separate image loading from entry-point preparation."]
fileRecommendations:
  readingOrder:
    - path: bl1/aarch64/bl1_entrypoint.S
      description: Early assembly entry for the reference first stage
      type: source
    - path: bl1/bl1_main.c
      description: First-stage initialization and next-image selection
      type: source
    - path: bl2/bl2_main.c
      description: Second-stage initialization and loading orchestration
      type: source
    - path: bl2/bl2_image_load_v2.c
      description: Image loading and handoff parameter construction
      type: source
    - path: bl31/bl31_main.c
      description: Runtime setup and preparation of the next execution context
      type: source
---

Assembly entry establishes enough processor state to run C. The stage's main routine then combines common initialization with platform hooks. Follow both sides of that boundary: common code expresses the sequence, while the platform supplies memory maps, devices, and image locations.

In [BL2's loader](bl2/bl2_image_load_v2.c), track image identifiers, destination memory, and entry-point metadata as separate objects. Bytes at an address do not establish a valid handoff. The next stage also needs the expected security state, arguments, and processor context.

Continue into [BL31](bl31/bl31_main.c) and identify the point where initialization gives way to preparation for the next image. Record which state belongs to the secure payload and which belongs to the non-secure payload. Treat BL32 as conditional; a boot configuration without a secure payload still needs a valid non-secure handoff.

```chapter-graph
bl1/aarch64/bl1_entrypoint.S -> bl1/bl1_main.c : enters first-stage C initialization
bl2/bl2_main.c -> bl2/bl2_image_load_v2.c : loads later images and prepares parameters
bl2/bl2_image_load_v2.c -> bl31/bl31_main.c : prepares the runtime image handoff
```

The graph shows the reading path across stages. It does not imply that stage boundaries are ordinary C function calls.

---
id: ch3
title: Chapter 3 — Authentication Is a Chain of Decisions
difficulty: intermediate
learningGoals: ["Separate packaging, loading, and authentication.", "Identify where platform trust anchors enter verification."]
fileRecommendations:
  readingOrder:
    - path: docs/design/trusted-board-boot.rst
      description: Trusted Board Boot model and chain of trust
      type: docs
    - path: drivers/auth/auth_mod.c
      description: Authentication framework and parent-image verification
      type: source
    - path: drivers/auth/tbbr/tbbr_cot_bl2.c
      description: BL2 chain-of-trust descriptors for the TBBR configuration
      type: source
    - path: tools/fiptool/fiptool.c
      description: Host-side Firmware Image Package construction and inspection
      type: source
---

A Firmware Image Package groups images for storage and lookup. Its presence does not prove that its contents are trusted. [The packaging tool](tools/fiptool/fiptool.c) answers which payload occupies an entry; [the authentication framework](drivers/auth/auth_mod.c) answers whether configured evidence permits that payload to run.

Trace an image from its chain-of-trust descriptor to the checks required by its parent. Identify the certificates, hashes, keys, and platform callbacks involved. A chain has to end in trust established outside the untrusted image, such as a provisioned root key or its hash.

Authentication also differs from rollback protection. A valid signature proves authorization by a key; it does not establish whether the image version satisfies the device's security policy. Locate the counter checks and platform storage behind that policy when evaluating a port.

Read the selected build configuration alongside this code. Authentication support in the repository does not establish that a particular firmware image enables it. As a reading exercise, explain both the success path and the point where a failed check prevents execution.

---
id: ch4
title: Chapter 4 — Runtime Services and Power Management
difficulty: intermediate
learningGoals: ["Connect an SMC request to service dispatch.", "Separate PSCI state management from platform power operations."]
fileRecommendations:
  readingOrder:
    - path: bl31/aarch64/runtime_exceptions.S
      description: EL3 exception entry and runtime dispatch path
      type: source
    - path: common/runtime_svc.c
      description: Runtime service registration and initialization
      type: source
    - path: services/std_svc/std_svc_setup.c
      description: Standard service setup and SMC routing
      type: source
    - path: lib/psci/psci_main.c
      description: PSCI request handling and operation selection
      type: source
---

An operating system requests firmware work through an architectural calling convention. For the SMC path, follow exception entry, saved register context, service selection, and the returned result. Treat caller arguments as inputs that require validation across a privilege boundary.

PSCI gives software a common interface for CPU and system power operations. The common implementation handles the protocol and state transitions; platform operations connect those decisions to the SoC's power controller. A CPU-on request crosses both an API boundary and a hardware boundary.

Open [the PSCI dispatcher](lib/psci/psci_main.c), choose one supported operation, and follow its argument checks before reading the platform implementation. For secondary CPU startup, also find the warm-entry path. Cold boot initialization alone does not explain how a powered-down CPU returns to service.

For each request, write down the caller, required execution state, shared state touched, and return value. This turns the runtime into a set of explicit contracts rather than a collection of privileged handlers.

---
id: ch5
title: Chapter 5 — Read a Platform Through Its Build
difficulty: advanced
learningGoals: ["Identify the configuration that selects a firmware image's behavior.", "Build a bounded reading plan for one platform."]
fileRecommendations:
  readingOrder:
    - path: Makefile
      description: Top-level build composition and stage selection
      type: source
    - path: plat/arm/board/fvp/platform.mk
      description: Concrete FVP platform composition
      type: source
    - path: docs/getting_started/build-options.rst
      description: Build-time controls and their constraints
      type: docs
    - path: plat/arm/board/fvp
      description: Reference platform hooks and hardware policy
      type: directory
---

Choose one platform before comparing ports. The FVP configuration provides a bounded starting point: use [its make fragment](plat/arm/board/fvp/platform.mk) to discover the source and options that form the image.

Record the architecture, reset entry, included stages, secure payload selection, authentication options, and memory layout. Then trace the platform hooks reached by the boot and runtime paths from earlier chapters. Conditional compilation makes the configuration part of the explanation.

Finish with a handoff table of your own: for each stage, record its load address, entry address, security state, and next image. Add the resident runtime services beneath that table. A complete first pass explains how the platform reaches the OS and which responsibilities remain in firmware afterward.
