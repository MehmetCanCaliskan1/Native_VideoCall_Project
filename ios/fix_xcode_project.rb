require 'xcodeproj'

project_path = '/Users/mehmetcancaliskan/Desktop/nativevideocall/ios/WebRTCDemo.xcodeproj'
project = Xcodeproj::Project.open(project_path)

# Ana target'ı bul (WebRTCDemo)
target = project.targets.find { |t| t.name == 'WebRTCDemo' }

if target
  # JitsiSDK klasörünün fiziksel yolu
  sdk_path = '/Users/mehmetcancaliskan/Desktop/nativevideocall/ios/WebRTCDemo/JitsiSDK'
  
  # Ana grup (WebRTCDemo) altında JitsiSDK grubunu bul veya oluştur
  main_group = project.main_group.find_subpath('WebRTCDemo', true)
  sdk_group = main_group.find_subpath('JitsiSDK', true)
  
  # Klasördeki dosyaları tara ve ekle
  Dir.glob(File.join(sdk_path, '**', '*.swift')).each do |file|
    relative_path = Pathname.new(file).relative_path_from(Pathname.new(sdk_path)).to_s
    sub_group = sdk_group
    path_parts = relative_path.split(File::SEPARATOR)
    file_name = path_parts.pop
    
    path_parts.each do |part|
      sub_group = sub_group.find_subpath(part, true)
    end
    
    unless sub_group.find_file_by_path(file_name)
      file_ref = sub_group.new_file(file)
      target.add_file_references([file_ref])
    end
  end

  # Eski dosyayı proje referanslarından kaldır (Recursive arama yaparak)
  def find_and_remove(group, file_name)
    group.children.each do |child|
      if child.is_a?(Xcodeproj::Project::Object::PBXFileReference) && child.name == file_name
        child.remove_from_project
        return true
      elsif child.is_a?(Xcodeproj::Project::Object::PBXGroup)
        return true if find_and_remove(child, file_name)
      end
    end
    false
  end

  if find_and_remove(project.main_group, 'PeerConnectionClient.swift')
    puts "Kaldırıldı: PeerConnectionClient.swift"
  end

  project.save
  puts "Xcode projesi başarıyla güncellendi."
else
  puts "Hata: 'WebRTCDemo' target'ı bulunamadı."
end
