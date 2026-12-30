Pod::Spec.new do |s|
  s.name = 'PoTailcat'
  s.version = '1.0.0'
  s.summary = 'Tailcat client streams to a paired Po host.'
  s.homepage = 'https://github.com/agimon-ai/po'
  # PoTailcatModule.swift and this podspec are part of @agimon-ai/po-native (see ../../../LICENSE).
  # The vendored CTailcat.xcframework and TailcatKit/*.swift stay BSD-3-Clause (see TAILCAT-LICENSE).
  s.license = { :type => 'FSL-1.1-MIT', :file => '../../../LICENSE' }
  s.author = 'AgiFlow'
  # TailcatKit and its Go runtime require iOS 17.
  s.platforms = { ios: '17.0' }
  s.swift_version = '5.9'
  s.source = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  # scripts/fetchTailcat.mjs vendors both from the pinned tailcat commit and checks their SHA-256.
  s.vendored_frameworks = 'CTailcat.xcframework'
  s.source_files = 'PoTailcatModule.swift', 'TailcatKit/*.swift'
  s.preserve_paths = 'TAILCAT-LICENSE'
  s.resource_bundles = { 'PoTailcatNotices' => ['TAILCAT-LICENSE'] }
  # The Go runtime and its net package need these on Darwin.
  s.frameworks = 'CoreFoundation', 'Security'
  s.libraries = 'resolv'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'SWIFT_COMPILATION_MODE' => 'wholemodule' }
end
