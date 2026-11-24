---
curatedRepoId: trusted-firmware-m
owner: TrustedFirmware-M
repo: trusted-firmware-m
revision: 0c4c99ba33b3e66deea070e149279278dc7647f4
guideId: trusted-firmware-m-guide
name: TrustedFirmware-M In The Mind
description: Understand secure boot, partition isolation, PSA service calls, and platform composition on microcontrollers
defaultOpenIds:
  - ch1
---

# TrustedFirmware-M In The Mind

Trusted Firmware-M (TF-M) provides a secure processing environment for constrained devices. This guide uses the TF-Mv2.1.0 baseline to connect boot, isolation, service calls, and persistent security state.

---
id: ch1
title: Chapter 1 — A Secure Environment Beside the Application
difficulty: beginner
learningGoals: ["Distinguish secure and non-secure processing environments.", "Explain the role of the Secure Partition Manager."]
fileRecommendations:
  readingOrder:
    - path: readme.rst
      description: Project purpose and supported deployment models
      type: docs
    - path: docs/design_docs/services/secure_partition_manager.rst
      description: Partition, service, and client runtime model
      type: docs
    - path: secure_fw/spm/core/main.c
      description: Secure core initialization and runtime startup
      type: source
---

Model TF-M as a protected service environment alongside the application. The non-secure processing environment runs application code, often with an RTOS. The secure processing environment owns selected resources and exposes controlled operations such as key use, storage, and attestation.

A secure partition groups services and their state. The Secure Partition Manager (SPM) manages access and execution within the firmware framework. The client-facing API, the partition runtime, and the hardware protection mechanism perform different jobs; trace their connections before treating a service call as a normal library call.

Cortex-M TrustZone is a common deployment mechanism, but TF-M also supports configurations with a separate secure processor. Follow the platform's actual entry path and communication mechanism. TF-M and TF-A address different processor environments; the TF-A EL3 stage model does not describe this runtime.

Read [secure startup](secure_fw/spm/core/main.c) for the ordering constraints. Protection setup precedes peripheral use, and platform initialization precedes services that depend on it. Identify where startup failures stop further execution.

---
id: ch2
title: Chapter 2 — Boot Establishes the First Boundary
difficulty: intermediate
learningGoals: ["Distinguish immutable trust from a signed mutable image.", "Locate TF-M's integration with MCUboot."]
fileRecommendations:
  readingOrder:
    - path: docs/design_docs/booting/tfm_secure_boot.rst
      description: Boot chain and MCUboot integration model
      type: docs
    - path: docs/design_docs/booting/secure_boot_rollback_protection.rst
      description: Security counters and rollback policy
      type: docs
    - path: bl2/ext/mcuboot/CMakeLists.txt
      description: Build integration for the external bootloader dependency
      type: source
    - path: secure_fw/spm/core/tfm_boot_data.c
      description: Secure runtime handling of boot information
      type: source
---

The runtime's isolation guarantees assume that trusted code reached execution through a trusted path. Begin with the immutable boot stage and provisioned trust anchor, then follow authentication of mutable firmware. A signed image alone does not protect a device whose verifier or root key is replaceable.

TF-M integrates MCUboot as its default second-stage bootloader. [The integration file](bl2/ext/mcuboot/CMakeLists.txt) selects and configures an external dependency; the TF-M checkout is not the complete MCUboot implementation. Record the dependency revision and platform settings before tracing image validation in that dependency.

Keep image authentication, update selection, and rollback policy distinct. Authentication checks authorization. Update logic chooses an image and handles interrupted transitions. Security counters constrain which authorized versions remain acceptable. Their details depend on the selected platform and boot configuration.

Continue into [boot data handling](secure_fw/spm/core/tfm_boot_data.c) to see how boot information reaches the secure runtime. Identify who creates each field and which consumer relies on it. Boot measurements and runtime service state have different lifetimes.

---
id: ch3
title: Chapter 3 — Trace a Request Across Isolation
difficulty: intermediate
learningGoals: ["Follow a non-secure client request into a secure service.", "Explain how IPC and secure function runtimes differ."]
fileRecommendations:
  readingOrder:
    - path: interface/include/psa/client.h
      description: Public client API and request data structures
      type: source
    - path: interface/src/tfm_tz_psa_ns_api.c
      description: TrustZone non-secure client entry path
      type: source
    - path: secure_fw/partitions/ns_agent_tz/psa_api_veneers.c
      description: Secure entry veneers for the TrustZone agent
      type: source
    - path: secure_fw/spm/core/psa_call_api.c
      description: Core service-call handling
      type: source
    - path: secure_fw/spm/core/backend_ipc.c
      description: IPC runtime backend
      type: source
    - path: secure_fw/spm/core/backend_sfn.c
      description: Secure function runtime backend
      type: source
---

Start with the client API's handle, request type, and input/output vectors. A pointer supplied by a client is a request to access memory across a boundary. Its address, size, permissions, and lifetime all matter.

For a TrustZone build, follow [the non-secure wrapper](interface/src/tfm_tz_psa_ns_api.c) through [the secure veneers](secure_fw/partitions/ns_agent_tz/psa_api_veneers.c) into the SPM. Identify where the runtime establishes caller identity and checks access before dispatching the operation. Multi-core configurations use a different transport; do not substitute this path for a mailbox trace.

The IPC runtime uses partition execution contexts and messaging. The secure function runtime follows a different execution model. Compare their backends with the configured isolation level before reasoning about scheduling, stacks, or blocking. The public API alone does not reveal the runtime's execution costs or boundaries.

```chapter-graph
interface/include/psa/client.h -> interface/src/tfm_tz_psa_ns_api.c : defines the client contract implemented by wrappers
interface/src/tfm_tz_psa_ns_api.c -> secure_fw/partitions/ns_agent_tz/psa_api_veneers.c : crosses the TrustZone entry boundary
secure_fw/spm/core/psa_call_api.c -> secure_fw/spm/core/backend_ipc.c : uses the selected IPC runtime path
```

For one request, record what the caller controls, what the runtime validates, and what data reaches the service. Repeat for a rejected request to locate the enforcement boundary.

---
id: ch4
title: Chapter 4 — Services Own Policy and Persistent State
difficulty: intermediate
learningGoals: ["Connect a service manifest to its request handler.", "Distinguish key use, storage, and attestation responsibilities."]
fileRecommendations:
  readingOrder:
    - path: secure_fw/partitions/crypto/tfm_crypto.yaml
      description: Crypto partition declaration and service configuration
      type: source
    - path: secure_fw/partitions/crypto/crypto_key_management.c
      description: Key management operations inside the crypto service
      type: source
    - path: secure_fw/partitions/internal_trusted_storage/tfm_its_req_mngr.c
      description: Internal trusted storage request handling
      type: source
    - path: secure_fw/partitions/protected_storage/tfm_ps_req_mngr.c
      description: Protected storage request handling
      type: source
    - path: secure_fw/partitions/initial_attestation/attest_core.c
      description: Attestation processing and claim assembly
      type: source
---

A service defines which operations a client may request against protected state. Start from [the crypto manifest](secure_fw/partitions/crypto/tfm_crypto.yaml), then connect its declaration to implementation and build inclusion. A manifest's existence does not establish that a platform enables the partition.

Key management separates permission to use a key from permission to export its material. Trace key identifiers, ownership, usage flags, and lifetime through one operation. Continue to the backend when an operation depends on hardware or persistent storage.

Internal Trusted Storage and Protected Storage expose different contracts. Follow their request managers into object ownership, flash access, and protection mechanisms. Determine which guarantees come from secure memory, cryptography, counters, and the platform's storage design.

Attestation produces evidence for a verifier. Trace the challenge, claims, and signing key through [the attestation core](secure_fw/partitions/initial_attestation/attest_core.c). A token's presence does not establish device identity or freshness without the verifier's trust anchors and challenge checks.

---
id: ch5
title: Chapter 5 — Configuration Defines the Security Architecture
difficulty: advanced
learningGoals: ["Connect isolation policy to platform enforcement.", "Produce a reading plan for a concrete target configuration."]
fileRecommendations:
  readingOrder:
    - path: CMakeLists.txt
      description: Top-level configuration and dependency composition
      type: source
    - path: config/config_base.cmake
      description: Baseline configuration used by platform and profile selection
      type: source
    - path: docs/design_docs/ff_isolation.rst
      description: Isolation model and protection requirements
      type: docs
    - path: docs/design_docs/software/hardware_abstraction_layer.rst
      description: Boundary between common firmware and platform enforcement
      type: docs
    - path: docs/getting_started/tfm_getting_started.rst
      description: Target selection and build workflow
      type: docs
---

Choose a platform and profile, then record the isolation level, enabled partitions, bootloader settings, and external dependencies. Read the resulting configuration alongside source conditionals. Two builds from the same checkout may expose different services and protection boundaries.

Use [the isolation design](docs/design_docs/ff_isolation.rst) to identify the intended separation. Follow the hardware abstraction layer into the selected platform to find its enforcement. Memory attribution, peripheral access, interrupts, and context switching must agree with that policy.

Complete the first pass with one end-to-end trace: authenticated boot, secure startup, a non-secure request, service execution, and return. Annotate the trust decision at each transition. This gives a concrete basis for comparing platforms without assuming that shared APIs imply identical hardware guarantees.
