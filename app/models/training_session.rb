require "json"

class TrainingSession < ApplicationRecord
  validates :session_code, presence: true, uniqueness: true
  validates :athlete, presence: true
  validates :session_date, presence: true

  def self.ensure_table!
    return true if connection.table_exists?(:training_sessions)

    connection.create_table :training_sessions do |t|
      t.string :session_code, null: false
      t.string :athlete, null: false
      t.string :coach
      t.string :routine_title
      t.string :session_date, null: false
      t.datetime :started_at
      t.datetime :ended_at
      t.string :style, default: "Crol / Libre"
      t.string :distance, default: "50 m"
      t.integer :distance_m, default: 50
      t.integer :pool_length_m, default: 25
      t.float :time_sec, default: 0.0
      t.float :split_50m, default: 0.0
      t.float :reaction_time, default: 0.0
      t.float :turn_time, default: 0.0
      t.float :stroke_rate, default: 0.0
      t.float :speed_ms, default: 0.0
      t.integer :total_strokes, default: 0
      t.float :pad1_peak_n, default: 0.0
      t.float :pad1_contact_time, default: 0.0
      t.float :takeoff_speed_ms, default: 0.0
      t.float :pad2_peak_n, default: 0.0
      t.float :pad2_contact_time, default: 0.0
      t.integer :telemetry_count, default: 0
      t.text :metrics_json
      t.timestamps
    end

    connection.add_index :training_sessions, :session_code, unique: true unless connection.index_exists?(:training_sessions, :session_code)
    connection.add_index :training_sessions, :athlete unless connection.index_exists?(:training_sessions, :athlete)
    connection.add_index :training_sessions, :session_date unless connection.index_exists?(:training_sessions, :session_date)
    reset_column_information
    true
  rescue => e
    Rails.logger.error("[TrainingSession.ensure_table!] #{e.message}")
    false
  end

  def self.next_session_code
    max_num = pluck(:session_code).map { |c| c.to_s[/\d+/].to_i }.max || 0
    format("SES-%03d", max_num + 1)
  end

  def parsed_metrics
    return {} if metrics_json.blank?
    JSON.parse(metrics_json)
  rescue JSON::ParserError
    {}
  end

  def raw_telemetries_scope
    return Telemetry.none unless started_at.present? && ended_at.present?
    Telemetry.where("created_at >= ? AND created_at <= ?", started_at, ended_at)
             .order(created_at: :asc, id: :asc)
  end

  def to_api_json
    m = parsed_metrics
    elbow = m["elbow_angle"] || {
      "avg" => 0, "min" => 0, "max" => 0, "iqr" => 0.0,
      "phase_entry" => 0, "phase_pull" => 0, "phase_push" => 0
    }
    shoulder = m["shoulder_angle"] || {
      "avg" => 0, "min" => 0, "max" => 0, "iqr" => 0.0
    }
    f_left = m["force_left"] || { "avg" => 0, "min" => 0, "max" => 0, "strokes" => [0, 0, 0, 0, 0, 0] }
    f_right = m["force_right"] || { "avg" => 0, "min" => 0, "max" => 0, "strokes" => [0, 0, 0, 0, 0, 0] }

    {
      "id" => session_code,
      "db_id" => id,
      "athlete" => athlete,
      "coach" => coach,
      "routine_title" => routine_title,
      "date" => session_date,
      "started_at" => started_at&.in_time_zone("America/Lima")&.iso8601,
      "ended_at" => ended_at&.in_time_zone("America/Lima")&.iso8601,
      "style" => style,
      "distance" => distance,
      "distance_m" => distance_m.to_i,
      "pool_length_m" => (pool_length_m || 25).to_i,
      "time_sec" => time_sec.to_f.round(3),
      "split_50m" => split_50m.to_f.round(2),
      "reaction_time" => reaction_time.to_f.round(3),
      "turn_time" => turn_time.to_f.round(3),
      "stroke_rate" => stroke_rate.to_f.round(1),
      "speed_ms" => speed_ms.to_f.round(2),
      "total_strokes" => total_strokes.to_i,
      "pad1_peak_n" => pad1_peak_n.to_f.round(2),
      "pad1_contact_time" => pad1_contact_time.to_f.round(3),
      "takeoff_speed_ms" => takeoff_speed_ms.to_f.round(2),
      "pad2_peak_n" => pad2_peak_n.to_f.round(2),
      "pad2_contact_time" => pad2_contact_time.to_f.round(3),
      "telemetry_count" => telemetry_count.to_i,
      "has_raw_telemetry" => (started_at.present? && ended_at.present? && telemetry_count.to_i > 0),
      "elbow_angle" => elbow,
      "shoulder_angle" => shoulder,
      "force_left" => f_left,
      "force_right" => f_right,
      "stroke_segments" => m["stroke_segments"] || []
    }
  end
end
