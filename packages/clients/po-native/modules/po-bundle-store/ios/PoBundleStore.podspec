Pod::Spec.new do |s|
  s.name = 'PoBundleStore'
  s.version = '1.0.0'
  s.summary = 'Durable storage for verified plugin bundles.'
  s.description = 'Keeps verified plugin modules under Application Support, excluded from backup.'
  s.license = 'UNLICENSED'
  s.author = 'Agimon'
  s.homepage = 'https://github.com/agimon-ai'
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.source = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'SWIFT_COMPILATION_MODE' => 'wholemodule' }
end
