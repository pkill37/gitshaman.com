---
curatedRepoId: aosp-platform-manifest
owner: aosp-mirror
repo: platform_manifest
revision: 5bc9a7ce1cd78dd53613bbfd0ebf506e1e4adb0f
guideId: aosp-platform-manifest-guide
name: AOSP Source In The Mind
description: Trace upstream Android from manifest and build configuration through boot, framework services, Binder, and runtime isolation
defaultOpenIds:
  - ch1
  - ch2
  - ch3
  - ch4
  - ch5
  - ch6
  - ch7
  - ch8
  - ch9
  - ch10
---

# AOSP Source In The Mind

Android is a collection of cooperating projects. A manifest selects their revisions and checkout paths; build configuration turns their modules into a product; init starts native services and the managed runtime; framework services coordinate applications through defined interfaces. This guide follows those boundaries in standard upstream AOSP.

The source baseline is `android-17.0.0_r1`. The manifest and selected platform projects come from Google's source host at locked commits. The catalog retains its AOSP mirror identity for stable navigation. The hosted workspace contains eleven core projects, not every dependency needed for a device build. Google applications, vendor binaries, device firmware, and device-specific kernels require separate inputs.

Source links use checkout-relative paths. File provenance identifies the owning project and commit. The editor omits binary files and text files larger than 2 MiB. Search and symbol extraction cover bounded portions of files, so open the linked source when a search misses a method. Cross-reference results are heuristic and do not establish a complete call graph.

---
id: ch1
title: Chapter 1 — Resolve the Manifest into a Source Tree
fileRecommendations:
  readingOrder:
    - path: default.xml
      description: Project remotes, release revision, checkout paths, and file mappings
      type: source
    - path: build/make/envsetup.sh
      description: Shell environment and product selection helpers
      type: source
---

Start with [default.xml](default.xml). Its default revision selects the Android 17 release tag, while each project maps an upstream repository to a checkout path. For example, `platform/build` mounts at `build/make`. The manifest's linkfile entries expose build helpers at conventional paths such as `build/envsetup.sh`.

The manifest uses a relative remote intended for `android.googlesource.com`. GitShaman fetches the manifest from that host, resolves project URLs against its original location, and locks the selected projects by commit.

For a full development checkout, follow AOSP's [source download instructions](https://source.android.com/docs/setup/download/downloading), including the host and Repo prerequisites. In a fresh checkout directory:

```sh
repo init -u https://android.googlesource.com/platform/manifest -b android-17.0.0_r1
repo sync
repo manifest -r -o resolved-manifest.xml
source build/envsetup.sh
lunch --help
```

Save the resolved manifest together with the chosen product, release configuration, variant, and vendor inputs. GitShaman's eleven-project reading workspace cannot replace that complete checkout.

---
id: ch2
title: Chapter 2 — Separate Modules from Product Selection
fileRecommendations:
  readingOrder:
    - path: packages/apps/Settings/Android.bp
      description: Settings application build declaration
      type: source
    - path: build/soong/android/module.go
      description: Soong module infrastructure
      type: source
    - path: build/make/core/product.mk
      description: Product inheritance and configuration
      type: source
---

Open the [Settings build declaration](packages/apps/Settings/Android.bp) to identify its module name, dependencies, and installation properties. Then inspect [Soong's module infrastructure](build/soong/android/module.go). An Android.bp file describes a module; product configuration determines which packages belong in a product.

[Product inheritance](build/make/core/product.mk) composes configuration across device and platform layers. Keep that selection separate from application permissions: platform API access, privileged installation, signing, and runtime authorization answer different questions.

After selecting a supported target using the release's [build instructions](https://source.android.com/docs/setup/build/building), `m Settings` builds the Settings module and its dependencies. Use the documented product build when an experiment also changes framework services or system images. Record the exact target before comparing build output.

---
id: ch3
title: Chapter 3 — Follow Boot into Init and Zygote
fileRecommendations:
  readingOrder:
    - path: system/core/init/main.cpp
      description: Init stage dispatch
      type: source
    - path: system/core/init/first_stage_init.cpp
      description: Early mounts and first-stage setup
      type: source
    - path: system/core/init/selinux.cpp
      description: Policy setup before second-stage init
      type: source
    - path: system/core/rootdir/init.zygote64.rc
      description: A concrete Zygote service command
      type: source
---

Boot ROM and bootloader code hand control to the device kernel before this platform trace begins. Linux starts `/init` as PID 1. Read [init's entry point](system/core/init/main.cpp) to distinguish first-stage work, SELinux setup, and second-stage execution.

[First-stage init](system/core/init/first_stage_init.cpp) prepares mounts and the transition to [SELinux setup](system/core/init/selinux.cpp). Second-stage init interprets [init.rc](system/core/rootdir/init.rc) and its imports, executes actions, and manages service processes. The exact mount and service configuration depends on the product.

The [64-bit Zygote service](system/core/rootdir/init.zygote64.rc) connects init configuration to app_process. Follow the selected device configuration before assuming every product uses this ABI arrangement. The hosted platform code explains the handoff; device bootloaders, vendor configuration, and kernel sources complete a particular device trace.

---
id: ch4
title: Chapter 4 — Start the Runtime and Framework Services
fileRecommendations:
  readingOrder:
    - path: frameworks/base/cmds/app_process/app_main.cpp
      description: Native entry into Android's managed runtime
      type: source
    - path: frameworks/base/core/java/com/android/internal/os/ZygoteInit.java
      description: Preload and system-server startup
      type: source
    - path: frameworks/base/services/java/com/android/server/SystemServer.java
      description: Framework service startup ordering
      type: source
---

[app_process](frameworks/base/cmds/app_process/app_main.cpp) bridges the native executable and the managed entry class. In [ZygoteInit](frameworks/base/core/java/com/android/internal/os/ZygoteInit.java), locate preload, the system-server fork, and the command loop used for later process creation.

[SystemServer](frameworks/base/services/java/com/android/server/SystemServer.java) starts framework services in phases. Those phases express dependencies: a service needing package or power state must start at a point where its prerequisites exist. Service startup and application startup have different entry paths even when both depend on Zygote.

For an application launch, continue through [ZygoteProcess](frameworks/base/core/java/android/os/ZygoteProcess.java) and [ZygoteConnection](frameworks/base/core/java/com/android/internal/os/ZygoteConnection.java). Identify the request arguments and receiving process before following the native fork code. Forking creates a process; later application initialization gives that process its application behavior.

---
id: ch5
title: Chapter 5 — Trace a Service Call through Binder
fileRecommendations:
  readingOrder:
    - path: frameworks/base/core/java/android/app/ContextImpl.java
      description: Framework service lookup
      type: source
    - path: frameworks/base/core/java/android/app/SystemServiceRegistry.java
      description: Manager construction and caching
      type: source
    - path: frameworks/base/core/java/android/os/IPowerManager.aidl
      description: Power-service Binder contract
      type: source
    - path: frameworks/base/services/core/java/com/android/server/power/PowerManagerService.java
      description: Server implementation and caller checks
      type: source
---

Use a power-service operation as a concrete framework example. A [Context lookup](frameworks/base/core/java/android/app/ContextImpl.java) reaches [SystemServiceRegistry](frameworks/base/core/java/android/app/SystemServiceRegistry.java), which constructs or retrieves the manager. Lookup alone does not prove that a remote transaction occurred.

Choose an operation in [PowerManager](frameworks/base/core/java/android/os/PowerManager.java), match it to [IPowerManager](frameworks/base/core/java/android/os/IPowerManager.aidl), and find its server entry in [PowerManagerService](frameworks/base/services/core/java/com/android/server/power/PowerManagerService.java). Record the arguments, caller identity checks, and state change. Generated AIDL plumbing may appear in build output rather than as checked-in Java source.

Below that contract, [IPCThreadState](frameworks/native/libs/binder/IPCThreadState.cpp) handles native Binder transactions. Compare its driver interaction with Linux's [Binder ioctl handling](repo:torvalds/linux/drivers/android/binder.c:binder_ioctl). The Linux guide has its own pinned kernel baseline; it explains the transport boundary without identifying the kernel shipped by a particular Android product.

---
id: ch6
title: Chapter 6 — Distinguish ART, Libcore, and Bionic
fileRecommendations:
  readingOrder:
    - path: art/runtime/runtime.cc
      description: ART runtime lifetime and initialization
      type: source
    - path: art/runtime/gc/heap.cc
      description: Managed heap configuration and collection
      type: source
    - path: libcore/luni/src/main/java/libcore/io/Libcore.java
      description: Java core-library operating-system interface
      type: source
    - path: bionic/libc/bionic/malloc_common.cpp
      description: Native allocation dispatch
      type: source
---

[ART](art/runtime/runtime.cc) implements the managed execution environment. Its [heap code](art/runtime/gc/heap.cc) handles managed memory policy and collection. [Libcore](libcore/luni/src/main/java/libcore/io/Libcore.java) supplies Java core-library infrastructure, including interfaces to operating-system functionality.

[Bionic's allocation integration](bionic/libc/bionic/malloc_common.cpp) belongs to the native C library layer. A Java object becoming unreachable and a native allocation being freed are separate events. For memory investigations, identify which layer owns the allocation and which process contains it before interpreting heap statistics.

Allocator implementations and runtime dependencies extend beyond these four entry files and beyond the hosted subset. Follow the manifest to find the actual dependency before attributing an allocation algorithm to Bionic or a native leak to ART's collector.

---
id: ch7
title: Chapter 7 — Locate Graphics and Media Service Boundaries
fileRecommendations:
  readingOrder:
    - path: frameworks/base/core/java/android/view/SurfaceControl.java
      description: Framework surface-control interface
      type: source
    - path: frameworks/native/services/surfaceflinger/SurfaceFlinger.cpp
      description: Display composition service
      type: source
    - path: frameworks/av/media/libmediaplayerservice/MediaPlayerService.cpp
      description: Media playback service
      type: source
---

Start at [SurfaceControl](frameworks/base/core/java/android/view/SurfaceControl.java) for framework surface operations and [SurfaceFlinger](frameworks/native/services/surfaceflinger/SurfaceFlinger.cpp) for display composition. Track which process submits work and which service owns the resulting state.

[MediaPlayerService](frameworks/av/media/libmediaplayerservice/MediaPlayerService.cpp) provides a separate playback investigation. Follow client creation and implementation selection before moving toward codecs or hardware. A display layer, a playback session, and a hardware driver represent different responsibilities.

Device-specific HALs and vendor drivers complete the hardware path. Use the full manifest and product configuration to identify them; the core platform subset does not establish how every device renders or decodes media.

---
id: ch8
title: Chapter 8 — Read Authorization at Each Boundary
fileRecommendations:
  readingOrder:
    - path: frameworks/base/core/java/android/os/Binder.java
      description: Binder identity and Java-side transaction infrastructure
      type: source
    - path: system/sepolicy/public/app.te
      description: Shared application-domain policy
      type: source
    - path: system/sepolicy/private/system_server.te
      description: System-server SELinux policy inputs
      type: source
---

Android combines application identity, framework permission checks, and kernel enforcement. [Binder](frameworks/base/core/java/android/os/Binder.java) exposes caller identity to service code. Revisit the power-service operation from chapter 5 and find its permission checks before the state mutation.

[Application-domain policy](system/sepolicy/public/app.te) and [system-server policy](system/sepolicy/private/system_server.te) describe another boundary. An application permission and an SELinux rule do not substitute for each other. Device policy composition also includes inputs outside these shared platform files.

For a denial, capture the caller, requested operation, and failure location. For an SELinux AVC, record the source context, target context, class, and permission, then inspect the product's compiled policy and its inputs. Changing a framework permission declaration alone does not resolve a kernel policy denial.

---
id: ch9
title: Chapter 9 — Follow a Settings Write to Its Provider
fileRecommendations:
  readingOrder:
    - path: packages/apps/Settings/AndroidManifest.xml
      description: Application components and requested permissions
      type: source
    - path: frameworks/base/core/java/android/provider/Settings.java
      description: Framework settings namespaces and access helpers
      type: source
    - path: frameworks/base/packages/SettingsProvider/src/com/android/providers/settings/SettingsProvider.java
      description: Provider-side access checks and storage handling
      type: source
---

The Settings application and SettingsProvider are distinct components. Inspect the [application manifest](packages/apps/Settings/AndroidManifest.xml), then open the [framework settings API](frameworks/base/core/java/android/provider/Settings.java). Its System, Secure, and Global namespaces have different scope and access rules.

Choose a write helper and follow its provider interaction into [SettingsProvider](frameworks/base/packages/SettingsProvider/src/com/android/providers/settings/SettingsProvider.java). Find the namespace, user identity, authorization, and notification handling. A successful write records state; a consumer may observe that state later or apply it only when initializing.

To finish a feature trace, find the reader of the same key and identify when it reads or observes changes. A preference screen alone does not explain the runtime effect. Preserve the user and process boundaries when comparing a UI value with behavior in a running service.

---
id: ch10
title: Chapter 10 — Compare Upstream Android with Its Distributions
fileRecommendations:
  readingOrder:
    - path: default.xml
      description: Upstream Android source composition
      type: source
    - path: repo:LineageOS/android/default.xml
      description: LineageOS manifest and project choices
      type: source
    - path: repo:GrapheneOS/platform_manifest/default.xml
      description: GrapheneOS manifest and project choices
      type: source
---

Compare [AOSP's manifest](default.xml) with [LineageOS](repo:LineageOS/android/default.xml) and [GrapheneOS](repo:GrapheneOS/platform_manifest/default.xml) before comparing a function. Identify the owning project, upstream baseline, distribution fork, and pinned commit for each file.

All three guides track the AOSP `android-17.0.0_r1` baseline. Each distribution fork still has its own locked project commits. Compare those commits against the matching upstream source before attributing a behavior to a distribution.

The LineageOS guide follows a PIN-layout setting; the GrapheneOS guide follows an exec-spawning switch. Use the source boundaries learned here to inspect those features: UI state, IPC contract, server authorization, persistent storage, and the runtime consumer. Shared project paths make navigation familiar, but do not establish identical implementation or behavior.

For a reproducible comparison, save resolved manifests, match product configuration, and compare the selected project commits. Keep vendor inputs and device kernels in scope whenever the claim reaches hardware or boot behavior.
