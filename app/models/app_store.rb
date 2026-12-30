require "json"

class AppStore < ApplicationRecord
  validates :key, presence: true, uniqueness: true

  def self.ensure_table!
    return true if connection.table_exists?(:app_stores)

    connection.create_table :app_stores do |t|
      t.string :key, null: false
      t.text :value_json, null: false
      t.timestamps
    end

    connection.add_index :app_stores, :key, unique: true unless connection.index_exists?(:app_stores, :key)
    reset_column_information
    true
  rescue => e
    Rails.logger.error("[AppStore.ensure_table!] #{e.message}")
    false
  end

  def self.read_json(key)
    return nil unless ensure_table!
    rec = find_by(key: key)
    return nil unless rec
    JSON.parse(rec.value_json)
  rescue => e
    Rails.logger.warn("[AppStore.read_json] #{e.message}")
    nil
  end

  def self.write_json(key, data)
    return false unless ensure_table!
    rec = find_or_initialize_by(key: key)
    rec.value_json = JSON.generate(data)
    rec.save!
    true
  rescue => e
    Rails.logger.warn("[AppStore.write_json] #{e.message}")
    false
  end
end
