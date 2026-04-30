require 'xcodeproj'

project_path = '/Users/mehmetcancaliskan/Desktop/nativevideocall/ios/WebRTCDemo.xcodeproj'
project = Xcodeproj::Project.open(project_path)

# 1. Dosya referansını bul
file_name = 'PeerConnectionClient.swift'
file_ref = project.files.find { |f| f.display_name == file_name }

if file_ref
  puts "Dosya referansı bulundu: #{file_ref.path}. Temizleniyor..."
  
  # 2. Tüm target'ların build phase'lerinden kaldır
  project.targets.each do |target|
    target.build_phases.each do |phase|
      if phase.is_a?(Xcodeproj::Project::Object::PBXSourcesBuildPhase)
        build_file = phase.files.find { |bf| bf.file_ref == file_ref }
        if build_file
          phase.remove_build_file(build_file)
          puts "Build phase'den kaldırıldı: #{target.name}"
        end
      end
    end
  end
  
  # 3. Proje hiyerarşisinden (gruplardan) kaldır
  file_ref.remove_from_project
  puts "Proje hiyerarşisinden kaldırıldı."
else
  puts "Dosya referansı zaten bulunamadı veya temizlenmiş."
end

# JitsiSDK dosyalarının derleme listesinde olduğundan emin ol
target = project.targets.find { |t| t.name == 'WebRTCDemo' }
if target
  project.main_group.find_subpath('WebRTCDemo/JitsiSDK', true).recursive_children.each do |child|
    if child.is_a?(Xcodeproj::Project::Object::PBXFileReference) && child.path.end_with?('.swift')
      unless target.source_build_phase.files.find { |bf| bf.file_ref == child }
        target.add_file_references([child])
        puts "Derleme listesine eklendi: #{child.path}"
      end
    end
  end
end

project.save
puts "Xcode projesi başarıyla temizlendi ve güncellendi."
