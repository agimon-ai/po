Pod::Spec.new do |s|
  s.name = 'PoLanTls'
  s.version = '1.0.0'
  s.summary = 'Certificate-pinned HTTPS and WSS to one paired LAN host.'
  s.description = 'Trusts exactly the leaf certificate a Po pairing QR named, with host name and validity still checked.'
  s.license = 'UNLICENSED'
  s.author = 'Agimon'
  s.homepage = 'https://github.com/agimon-ai'
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.source = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'Security'
  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'SWIFT_COMPILATION_MODE' => 'wholemodule' }
end
