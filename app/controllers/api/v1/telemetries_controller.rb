require 'json'
require 'bcrypt'
require 'securerandom'

module Api
  module V1
    class TelemetriesController < ApplicationController
      skip_before_action :verify_authenticity_token

      DB_FILE = Rails.root.join('db', 'users_db.json')

      @@active_pool_session = {
        "active" => false, "athlete" => nil, "style" => nil,
        "distance" => nil, "coach" => nil, "routine_title" => nil,
        "start_timestamp" => nil, "last_lap_timestamp" => nil,
        "laps" => 0, "last_lap_split" => 0.0, "live_speed_ms" => 0.0,
        "reaction_time" => 0.0, "turn_time" => 0.0
      }

      @@last_pad_touch = {
        "pad_side" => "SIN TOQUES",
        "sensor_triggered" => 0,
        "peak_value" => 0.0,
        "contact_time" => 0.0,
        "timestamp" => "--:--:--"
      }

      @@last_smartwatch_ping = {
        "last_seen" => nil,
        "hand" => "Izquierda (Left)",
        "is_left" => true,
        "battery" => 100,
        "uptime_sec" => 0
      }

      def index
        render json: Telemetry.order(id: :desc).limit(150)
      end

      def create
        # Registra presencia y batería del smartwatch incluso sin sesión activa
        record_smartwatch_ping!

        unless @@active_pool_session["active"]
          render json: {
            status: "ignored",
            message: "Sin entrenamiento activo (ping registrado)",
            active_session: false,
            pool_session_active: false
          }, status: :ok
          return
        end

        # 1) Recepción por lotes (si algún dispositivo envía samples: [...])
        if params[:samples].is_a?(Array) && params[:samples].any?
          now = Time.current
          total = params[:samples].size
          rows = params[:samples].each_with_index.map do |sample, idx|
            permitted = sample.permit(
              :hand, :is_left, :battery, :battery_voltage, :charging_qi,
              :uptime_sec, :elbow_angle, :elbow_min, :elbow_max,
              :shoulder_angle, :shoulder_min, :shoulder_max,
              :phase_entry, :phase_pull, :phase_push,
              :force_n, :force_left, :force_right,
              :strokes, :stroke_rate
            ).to_h
            sample_time = now - ((total - 1 - idx) * 0.1)
            permitted.merge("created_at" => sample_time, "updated_at" => sample_time)
          end

          Telemetry.insert_all!(rows)

          render json: {
            status: "ok",
            inserted: rows.size,
            active_session: true,
            pool_session_active: true
          }, status: :ok
          return
        end

        attrs = telemetry_params.to_h
        is_pad = attrs["hand"].to_s.start_with?("PAD_")

        # 2) Plataforma de carga (PAD_): se guarda individualmente y registra vuelta en vivo
        if is_pad
          telemetry = Telemetry.new(attrs)
          if telemetry.save
            publish_mqtt_async(telemetry)

            contact_sec = telemetry.stroke_rate.to_f > 0 ? telemetry.stroke_rate.to_f : telemetry.uptime_sec.to_f
            register_pad_lap!(contact_sec)

            render json: {
              status: "ok",
              active_session: true,
              pool_session_active: true,
              laps: @@active_pool_session["laps"],
              last_lap_split: @@active_pool_session["last_lap_split"],
              live_speed_ms: @@active_pool_session["live_speed_ms"]
            }, status: :ok
          else
            render json: { error: telemetry.errors.full_messages }, status: :unprocessable_entity
          end
          return
        end

        # 3) Smartwatch sellado: interpolación lineal a 10 Hz (10 datos/segundo)
        now = Time.current
        prev = Telemetry.where("hand IS NULL OR hand NOT LIKE ?", "PAD_%").order(id: :desc).first
        dt = prev ? (now - prev.created_at) : 0.0

        if prev
          effective_dt = dt.clamp(1.0, 15.0)
          steps = (effective_dt * 10.0).round.clamp(10, 150)
          rows = (1..steps).map do |i|
            ratio = i.to_f / steps
            sample_time = now - ((steps - i) * 0.1)
            build_interpolated_row(prev, attrs, ratio, sample_time)
          end
          Telemetry.insert_all!(rows)
          publish_mqtt_async(Telemetry.new(attrs))
          inserted_count = rows.size
        else
          telemetry = Telemetry.new(attrs)
          unless telemetry.save
            return render json: { error: telemetry.errors.full_messages }, status: :unprocessable_entity
          end
          publish_mqtt_async(telemetry)
          inserted_count = 1
        end

        render json: {
          status: "ok",
          inserted: inserted_count,
          active_session: true,
          pool_session_active: true
        }, status: :ok
      end

      def smartwatch_status
        last = Telemetry.order(id: :desc).first
        db_connected = last && (Time.now - last.created_at) <= 20
        ping_connected = @@last_smartwatch_ping["last_seen"] && (Time.now - @@last_smartwatch_ping["last_seen"]) <= 20
        connected = !!(db_connected || ping_connected)

        if ping_connected && !db_connected
          hand = @@last_smartwatch_ping["hand"]
          is_left = @@last_smartwatch_ping["is_left"]
          battery = @@last_smartwatch_ping["battery"]
          uptime_sec = @@last_smartwatch_ping["uptime_sec"]
          active_force = 0
        else
          hand = last&.hand || @@last_smartwatch_ping["hand"] || "Izquierda (Left)"
          is_left = last.nil? || last.is_left.nil? ? @@last_smartwatch_ping["is_left"] : last.is_left
          battery = last&.battery || @@last_smartwatch_ping["battery"] || 100
          uptime_sec = last&.uptime_sec || @@last_smartwatch_ping["uptime_sec"] || 0
          active_force = last&.force_n.to_f > 0 ? last.force_n : (is_left ? (last&.force_left || 0) : (last&.force_right || 0))
        end

        render json: {
          connected: connected,
          hand: hand,
          is_left: is_left,
          battery: battery,
          uptime_sec: uptime_sec,
          elbow_angle: db_connected ? (last&.elbow_angle || 0) : 0,
          elbow_min: db_connected ? (last&.elbow_min || 0) : 0,
          elbow_max: db_connected ? (last&.elbow_max || 0) : 0,
          shoulder_angle: db_connected ? (last&.shoulder_angle || 0) : 0,
          shoulder_min: db_connected ? (last&.shoulder_min || 0) : 0,
          shoulder_max: db_connected ? (last&.shoulder_max || 0) : 0,
          phase_entry: db_connected ? (last&.phase_entry || 0) : 0,
          phase_pull: db_connected ? (last&.phase_pull || 0) : 0,
          phase_push: db_connected ? (last&.phase_push || 0) : 0,
          force_n: active_force,
          force_left: is_left ? active_force : 0,
          force_right: is_left ? 0 : active_force,
          strokes: db_connected ? (last&.strokes || 0) : 0,
          stroke_rate: db_connected ? (last&.stroke_rate || 55.4) : 0,
          pad_side: @@last_pad_touch["pad_side"],
          pad_sensor: @@last_pad_touch["sensor_triggered"],
          pad_peak: @@last_pad_touch["peak_value"],
          pad_contact_time: @@last_pad_touch["contact_time"],
          pad_time: @@last_pad_touch["timestamp"]
        }
      end

      def athletes
        render json: load_db["athletes"].map { |u| safe_user(u) }
      end

      def sessions
        render json: load_db["sessions"]
      end

      def admin_users
        return unless require_role!("admin")
        db = load_db
        render json: {
          admins: db["admins"].map { |u| safe_user(u) },
          coaches: db["coaches"].map { |u| safe_user(u) },
          athletes: db["athletes"].map { |u| safe_user(u) }
        }
      end

      def me
        if session[:user].is_a?(Hash) && session[:user]["email"].present?
          render json: { authenticated: true, user: session[:user] }
        else
          render json: { authenticated: false }
        end
      end

      def logout
        reset_session
        render json: { status: "success" }
      end

      def register
        db = load_db
        name = params[:name].to_s.strip
        email = params[:email].to_s.strip.downcase
        password = params[:password].to_s.strip
        role = params[:role].presence || "athlete"

        if name.empty? || email.empty? || password.length < 6
          return render json: { status: "error", message: "Completa todos los campos (contraseña mínimo 6 caracteres)." }, status: :bad_request
        end

        all_users = db["admins"] + db["coaches"] + db["athletes"]
        if all_users.any? { |u| u["email"].downcase == email }
          return render json: { status: "error", message: "Este correo electrónico ya se encuentra registrado." }, status: :bad_request
        end

        target_key = { "coach" => "coaches", "admin" => "admins", "athlete" => "athletes" }[role] || "athletes"
        new_user = { "name" => name, "email" => email, "password" => hash_password(password), "role" => role }
        db[target_key] << new_user
        save_db(db)

        public_user = safe_user(new_user)
        session[:user] = public_user
        render json: { status: "success", user: public_user }
      end

      def login
        db = load_db
        email = params[:email].to_s.strip.downcase
        password = params[:password].to_s.strip
        role = params[:role].presence || "athlete"

        target_key = { "coach" => "coaches", "admin" => "admins", "athlete" => "athletes" }[role] || "athletes"
        found = (db[target_key] || []).find { |u| u["email"].downcase == email }

        if found && valid_password?(found["password"], password)
          unless bcrypt_hash?(found["password"])
            found["password"] = hash_password(password)
            save_db(db)
          end
          public_user = safe_user(found)
          session[:user] = public_user
          render json: { status: "success", user: public_user }
        else
          render json: { status: "error", message: "Usuario, contraseña, correo o rol incorrectos." }, status: :unauthorized
        end
      end

      def recover
        render json: { status: "error", message: "Debes verificar el código enviado a tu correo electrónico." }, status: :forbidden
      end

      def recover_request
        db = load_db
        email = params[:email].to_s.strip.downcase
        user = find_user_by_email(db, email)

        unless user
          return render json: { status: "error", message: "No existe ninguna cuenta registrada con ese correo." }, status: :not_found
        end

        code = format("%06d", SecureRandom.random_number(1_000_000))
        db["recovery_codes"] ||= {}
        db["recovery_codes"][email] = {
          "code" => code,
          "expires_at" => (Time.now + 15 * 60).to_i
        }
        save_db(db)

        EmailService.send_recovery_code(to_email: email, user_name: user["name"], code: code)
        render json: { status: "success", message: "Enviamos un código de 6 dígitos a #{email}. Revisa tu bandeja de entrada o spam." }
      rescue => e
        Rails.logger.error("[recover_request] #{e.message}")
        render json: { status: "error", message: "Error al enviar el correo: #{e.message}" }, status: :internal_server_error
      end

      def recover_confirm
        db = load_db
        email = params[:email].to_s.strip.downcase
        code = params[:code].to_s.strip
        new_password = params[:new_password].to_s.strip

        if new_password.length < 6
          return render json: { status: "error", message: "La nueva contraseña debe tener al menos 6 caracteres." }, status: :bad_request
        end

        record = (db["recovery_codes"] || {})[email]
        if record.nil? || record["code"] != code
          return render json: { status: "error", message: "El código de verificación es incorrecto." }, status: :unauthorized
        end

        if Time.now.to_i > record["expires_at"].to_i
          db["recovery_codes"].delete(email)
          save_db(db)
          return render json: { status: "error", message: "El código ha expirado. Solicita uno nuevo." }, status: :unauthorized
        end

        user = find_user_by_email(db, email)
        unless user
          return render json: { status: "error", message: "Usuario no encontrado." }, status: :not_found
        end

        user["password"] = hash_password(new_password)
        db["recovery_codes"].delete(email)
        save_db(db)

        render json: { status: "success", message: "Contraseña actualizada con éxito para #{user['name']}. Ya puedes iniciar sesión." }
      end

      def session_status
        render json: @@active_pool_session
      end

      def session_start
        return unless require_role!("coach", "admin")
        if @@active_pool_session["active"]
          return render json: { status: "error", message: "Ya existe un entrenamiento activo en piscina." }, status: :bad_request
        end

        now_f = Time.now.to_f
        @@active_pool_session = {
          "active" => true,
          "athlete" => params[:athlete],
          "style" => params[:style] || "Crol / Libre",
          "distance" => params[:distance] || "50 m",
          "coach" => session.dig(:user, "name") || params[:coach] || "Pepe Gómez",
          "routine_title" => params[:routine_title] || "Sesión en Piscina",
          "start_timestamp" => now_f,
          "last_lap_timestamp" => now_f,
          "laps" => 0,
          "last_lap_split" => 0.0,
          "live_speed_ms" => 0.0,
          "reaction_time" => 0.0,
          "turn_time" => 0.0
        }
        render json: { status: "success", session: @@active_pool_session }
      end

      def session_stop
        return unless require_role!("coach", "admin")
        unless @@active_pool_session["active"]
          return render json: { status: "error", message: "No hay ninguna sesión en curso." }, status: :bad_request
        end

        db = load_db
        elapsed = [12.5, Time.now.to_f - @@active_pool_session["start_timestamp"].to_f].max.round(3)
        dist_str = @@active_pool_session["distance"].to_s
        dist_m = dist_str.include?("1 km") ? 1000 : (dist_str[/\d+/]&.to_i || 50)
        speed_ms = (dist_m.to_f / elapsed).round(2)
        split_50 = (dist_m <= 50 ? elapsed : (elapsed / (dist_m / 50.0))).round(2)

        last = Telemetry.where("hand IS NULL OR hand NOT LIKE ?", "PAD_%").order(id: :desc).first
        sw_active = last && (Time.now - last.created_at) <= 60

        elbow_avg = (sw_active && last.elbow_angle.to_i > 0) ? last.elbow_angle : 89
        elbow_min = (sw_active && last.elbow_min.to_i > 0) ? last.elbow_min : [0, elbow_avg - 3].max
        elbow_max = (sw_active && last.elbow_max.to_i > 0) ? last.elbow_max : [165, elbow_avg + 3].min

        shoulder_avg = (sw_active && last.shoulder_angle.to_i > 0) ? last.shoulder_angle : 56
        shoulder_min = (sw_active && last.shoulder_min.to_i > 0) ? last.shoulder_min : [0, shoulder_avg - 3].max
        shoulder_max = (sw_active && last.shoulder_max.to_i > 0) ? last.shoulder_max : [120, shoulder_avg + 3].min

        is_left = last.nil? || last.is_left.nil? ? true : last.is_left
        active_force = (sw_active && last.force_n.to_i > 0) ? last.force_n.to_i : 0

        if is_left
          f_left = (sw_active && last.force_left.to_i > 0) ? last.force_left.to_i : active_force
          f_right = 0
        else
          f_left = 0
          f_right = (sw_active && last.force_right.to_i > 0) ? last.force_right.to_i : active_force
        end

        spm = (sw_active && last.stroke_rate.to_f > 0) ? last.stroke_rate.to_f : 55.6

        new_session = {
          "id" => format("SES-%03d", db["sessions"].length + 1),
          "athlete" => @@active_pool_session["athlete"],
          "date" => Time.now.strftime("%Y-%m-%d"),
          "style" => @@active_pool_session["style"],
          "distance" => @@active_pool_session["distance"],
          "distance_m" => dist_m,
          "time_sec" => elapsed,
          "split_50m" => split_50,
          "reaction_time" => @@active_pool_session["reaction_time"] || 0.0,
          "turn_time" => @@active_pool_session["turn_time"] || 0.0,
          "stroke_rate" => spm.round(1),
          "speed_ms" => speed_ms,
          "elbow_angle" => {
            "avg" => elbow_avg, "min" => elbow_min, "max" => elbow_max,
            "iqr" => [1.5, ((elbow_max - elbow_min) * 0.5).round(1)].max,
            "phase_entry" => (sw_active && last.phase_entry.to_i > 0) ? last.phase_entry : 30,
            "phase_pull" => elbow_avg,
            "phase_push" => (sw_active && last.phase_push.to_i > 0) ? last.phase_push : 151
          },
          "shoulder_angle" => {
            "avg" => shoulder_avg, "min" => shoulder_min, "max" => shoulder_max,
            "iqr" => [1.5, ((shoulder_max - shoulder_min) * 0.5).round(1)].max
          },
          "force_left" => f_left > 0 ? {
            "avg" => f_left, "min" => [0, f_left - 14].max, "max" => f_left + 14,
            "strokes" => [[0, f_left - 6].max, f_left + 2, [0, f_left - 3].max, f_left + 8, [0, f_left - 2].max, f_left + 2]
          } : { "avg" => 0, "min" => 0, "max" => 0, "strokes" => [0, 0, 0, 0, 0, 0] },
          "force_right" => f_right > 0 ? {
            "avg" => f_right, "min" => [0, f_right - 14].max, "max" => f_right + 14,
            "strokes" => [[0, f_right - 5].max, f_right + 3, [0, f_right - 2].max, f_right + 7, [0, f_right - 1].max, f_right + 3]
          } : { "avg" => 0, "min" => 0, "max" => 0, "strokes" => [0, 0, 0, 0, 0, 0] }
        }

        db["sessions"] << new_session
        save_db(db)
        @@active_pool_session["active"] = false
        render json: { status: "success", session: new_session }
      end

      def activities
        db = load_db
        render json: (db["routines"][params[:athlete]] || [])
      end

      def add_activity
        return unless require_role!("coach", "admin")
        db = load_db
        athlete = params[:athlete]
        db["routines"][athlete] ||= []
        db["routines"][athlete] << {
          "id" => "rut-#{Time.now.to_i}",
          "style" => params[:style] || "Crol / Libre",
          "distance" => params[:distance] || "100 m",
          "title" => params[:title],
          "desc" => params[:desc],
          "assigned_by" => session.dig(:user, "name") || params[:assigned_by] || "Entrenador",
          "date" => Time.now.strftime("%Y-%m-%d")
        }
        save_db(db)
        render json: { status: "success" }
      end

      def pool_pad_touch
        unless @@active_pool_session["active"]
          render json: {
            status: "ignored",
            message: "Sin entrenamiento activo",
            active_session: false
          }, status: :ok
          return
        end

        pad_side = params[:pad_side] || "VUELTA_50M"
        sensor_num = params[:sensor_triggered].to_i
        peak_val = params[:peak_value].to_f.round(2)
        contact_sec = params[:contact_time].to_f.round(3)

        @@last_pad_touch = {
          "pad_side" => pad_side,
          "sensor_triggered" => sensor_num,
          "peak_value" => peak_val,
          "contact_time" => contact_sec,
          "timestamp" => Time.now.strftime("%H:%M:%S")
        }

        register_pad_lap!(contact_sec)

        render json: {
          status: "ok",
          pad_side: pad_side,
          sensor_triggered: sensor_num,
          peak_value: peak_val,
          contact_time: contact_sec,
          laps: @@active_pool_session["laps"],
          last_lap_split: @@active_pool_session["last_lap_split"],
          live_speed_ms: @@active_pool_session["live_speed_ms"],
          active_session: true
        }
      end

      private

      def record_smartwatch_ping!
        sample = if params[:samples].is_a?(Array) && params[:samples].any?
                   params[:samples].last
                 elsif params[:telemetry].is_a?(ActionController::Parameters)
                   params[:telemetry]
                 else
                   params
                 end

        hand_val = sample[:hand].to_s
        return if hand_val.start_with?("PAD_")

        @@last_smartwatch_ping["last_seen"] = Time.now
        @@last_smartwatch_ping["hand"] = hand_val unless hand_val.empty?
        unless sample[:is_left].nil?
          @@last_smartwatch_ping["is_left"] = ActiveModel::Type::Boolean.new.cast(sample[:is_left])
        end
        @@last_smartwatch_ping["battery"] = sample[:battery].to_i unless sample[:battery].nil?
        @@last_smartwatch_ping["uptime_sec"] = sample[:uptime_sec].to_i unless sample[:uptime_sec].nil?
      end

      def register_pad_lap!(contact_sec)
        return unless @@active_pool_session["active"] && @@active_pool_session["start_timestamp"]

        now_f = Time.now.to_f
        @@active_pool_session["turn_time"] = contact_sec.to_f.round(3) if contact_sec.to_f > 0

        last_ts = (@@active_pool_session["last_lap_timestamp"] || @@active_pool_session["start_timestamp"]).to_f
        split = (now_f - last_ts).round(3)

        # Filtro anti-rebote de 3 s (evita contar doble si el ESP32 envía a 2 rutas por el mismo toque)
        if split >= 3.0
          @@active_pool_session["laps"] = @@active_pool_session["laps"].to_i + 1
          @@active_pool_session["last_lap_split"] = split
          @@active_pool_session["last_lap_timestamp"] = now_f

          # Distancia de 1 vuelta (A -> B -> A): 50 m por defecto (piscina de 25 m), o la distancia elegida si es menor
          dist_str = @@active_pool_session["distance"].to_s
          dist_m = dist_str.include?("1 km") ? 1000 : (dist_str[/\d+/]&.to_i || 50)
          lap_distance = dist_m < 50 ? dist_m.to_f : 50.0
          @@active_pool_session["live_speed_ms"] = (lap_distance / split).round(2)
        end
      end

      def publish_mqtt_async(telemetry)
        Thread.new do
          begin
            MqttPublisher.publish_telemetry(telemetry)
          rescue => e
            Rails.logger.warn("[MqttPublisher] #{e.message}")
          end
        end
      end

      def lerp_int(a, b, ratio)
        a_val = a.to_f
        b_val = b.to_f
        (a_val + (b_val - a_val) * ratio).round
      end

      def lerp_float(a, b, ratio, decimals = 2)
        a_val = a.to_f
        b_val = b.to_f
        (a_val + (b_val - a_val) * ratio).round(decimals)
      end

      def build_interpolated_row(prev, curr, ratio, timestamp)
        row = curr.dup
        %w[
          elbow_angle elbow_min elbow_max
          shoulder_angle shoulder_min shoulder_max
          phase_entry phase_pull phase_push
          force_n force_left force_right
        ].each do |field|
          next unless curr.key?(field)
          row[field] = lerp_int(prev.public_send(field), curr[field], ratio)
        end

        if curr.key?("stroke_rate")
          row["stroke_rate"] = lerp_float(prev.stroke_rate, curr["stroke_rate"], ratio, 1)
        end
        if curr.key?("battery_voltage")
          row["battery_voltage"] = lerp_float(prev.battery_voltage, curr["battery_voltage"], ratio, 2)
        end

        row.merge("created_at" => timestamp, "updated_at" => timestamp)
      end

      def hash_password(plain)
        BCrypt::Password.create(plain).to_s
      end

      def bcrypt_hash?(value)
        value.to_s.start_with?("$2a$", "$2b$", "$2y$")
      end

      def valid_password?(stored, plain)
        return false if stored.to_s.empty? || plain.to_s.empty?
        if bcrypt_hash?(stored)
          BCrypt::Password.new(stored) == plain
        else
          stored == plain
        end
      rescue BCrypt::Errors::InvalidHash
        false
      end

      def safe_user(user)
        { "name" => user["name"], "email" => user["email"], "role" => user["role"] }
      end

      def find_user_by_email(db, email)
        ["athletes", "coaches", "admins"].each do |group|
          found = (db[group] || []).find { |u| u["email"].downcase == email }
          return found if found
        end
        nil
      end

      def require_role!(*allowed_roles)
        current_role = session.dig(:user, "role")
        if current_role && allowed_roles.include?(current_role)
          true
        else
          render json: { status: "error", message: "Acceso denegado: permisos insuficientes." }, status: :forbidden
          false
        end
      end

      def telemetry_params
        params.fetch(:telemetry, params).permit(
          :hand, :is_left, :battery, :battery_voltage, :charging_qi,
          :uptime_sec, :elbow_angle, :elbow_min, :elbow_max,
          :shoulder_angle, :shoulder_min, :shoulder_max,
          :phase_entry, :phase_pull, :phase_push,
          :force_n, :force_left, :force_right,
          :strokes, :stroke_rate
        )
      end

      def load_db
        if File.exist?(DB_FILE)
          JSON.parse(File.read(DB_FILE)) rescue default_db
        else
          db = default_db
          save_db(db)
          db
        end
      end

      def save_db(db)
        File.write(DB_FILE, JSON.pretty_generate(db))
      end

      def default_db
        {
          "admins" => [{ "name" => "Administrador General", "email" => "admin@swiitroom.com", "password" => "admin123", "role" => "admin" }],
          "coaches" => [{ "name" => "Pepe Gómez", "email" => "coach@swiitroom.com", "password" => "coach123", "role" => "coach" }],
          "athletes" => [
            { "name" => "Mario Peinado", "email" => "atleta@swiitroom.com", "password" => "atleta123", "role" => "athlete" },
            { "name" => "Pepe Juárez", "email" => "pepej@swiitroom.com", "password" => "123", "role" => "athlete" },
            { "name" => "Jaime Pastor", "email" => "jaime@swiitroom.com", "password" => "123", "role" => "athlete" }
          ],
          "recovery_codes" => {},
          "routines" => {
            "Mario Peinado" => [
              { "id" => "rut-101", "style" => "Crol / Libre", "distance" => "100 m", "title" => "Velocidad Anaeróbica 100m", "desc" => "Salida explosiva desde pad (tiempo de reacción < 0.65s), mantener codo alto (EVF > 85°) en tracción y viraje rápido en 50m.", "assigned_by" => "Pepe Gómez", "date" => "2026-11-05" },
              { "id" => "rut-102", "style" => "Mariposa", "distance" => "50 m", "title" => "Potencia de Brazada en Mariposa", "desc" => "Enfoque en simetría de tracción entre brazo izquierdo y derecho. Frecuencia objetivo: 56 brazadas/min.", "assigned_by" => "Pepe Gómez", "date" => "2026-11-07" }
            ],
            "Pepe Juárez" => [
              { "id" => "rut-103", "style" => "Espalda", "distance" => "200 m", "title" => "Resistencia Aeróbica en Espalda", "desc" => "Mantener rolido constante, entrada limpia del hombro a 32° y viraje < 1.25s.", "assigned_by" => "Pepe Gómez", "date" => "2026-11-06" }
            ]
          },
          "sessions" => [
            { "id" => "SES-001", "athlete" => "Mario Peinado", "date" => "2026-10-20", "style" => "Crol / Libre", "distance" => "50 m", "distance_m" => 50, "time_sec" => 25.40, "split_50m" => 25.40, "reaction_time" => 0.64, "turn_time" => 1.18, "stroke_rate" => 56.5, "speed_ms" => 1.97, "elbow_angle" => { "avg" => 88, "min" => 84, "max" => 92, "iqr" => 4.2, "phase_entry" => 32, "phase_pull" => 88, "phase_push" => 148 }, "shoulder_angle" => { "avg" => 54, "min" => 49, "max" => 58, "iqr" => 3.5 }, "force_left" => { "avg" => 425, "min" => 405, "max" => 442, "strokes" => [420, 428, 415, 435, 422, 430] }, "force_right" => { "avg" => 440, "min" => 420, "max" => 455, "strokes" => [438, 445, 432, 450, 436, 442] } },
            { "id" => "SES-002", "athlete" => "Mario Peinado", "date" => "2026-10-24", "style" => "Crol / Libre", "distance" => "100 m", "distance_m" => 100, "time_sec" => 54.80, "split_50m" => 26.50, "reaction_time" => 0.62, "turn_time" => 1.15, "stroke_rate" => 54.2, "speed_ms" => 1.82, "elbow_angle" => { "avg" => 89, "min" => 85, "max" => 93, "iqr" => 3.8, "phase_entry" => 31, "phase_pull" => 89, "phase_push" => 150 }, "shoulder_angle" => { "avg" => 55, "min" => 50, "max" => 59, "iqr" => 3.1 }, "force_left" => { "avg" => 418, "min" => 398, "max" => 435, "strokes" => [415, 422, 410, 428, 416, 420] }, "force_right" => { "avg" => 432, "min" => 412, "max" => 448, "strokes" => [430, 436, 425, 442, 428, 434] } },
            { "id" => "SES-006", "athlete" => "Mario Peinado", "date" => "2026-11-07", "style" => "Crol / Libre", "distance" => "100 m", "distance_m" => 100, "time_sec" => 53.15, "split_50m" => 25.80, "reaction_time" => 0.59, "turn_time" => 1.11, "stroke_rate" => 56.8, "speed_ms" => 1.88, "elbow_angle" => { "avg" => 91, "min" => 88, "max" => 94, "iqr" => 2.5, "phase_entry" => 30, "phase_pull" => 91, "phase_push" => 155 }, "shoulder_angle" => { "avg" => 57, "min" => 54, "max" => 60, "iqr" => 2.4 }, "force_left" => { "avg" => 438, "min" => 422, "max" => 452, "strokes" => [432, 440, 435, 446, 436, 440] }, "force_right" => { "avg" => 448, "min" => 434, "max" => 460, "strokes" => [445, 450, 442, 456, 446, 450] } },
            { "id" => "SES-007", "athlete" => "Pepe Juárez", "date" => "2026-11-02", "style" => "Crol / Libre", "distance" => "50 m", "distance_m" => 50, "time_sec" => 26.20, "split_50m" => 26.20, "reaction_time" => 0.65, "turn_time" => 1.21, "stroke_rate" => 53.8, "speed_ms" => 1.91, "elbow_angle" => { "avg" => 86, "min" => 82, "max" => 90, "iqr" => 3.6, "phase_entry" => 34, "phase_pull" => 86, "phase_push" => 145 }, "shoulder_angle" => { "avg" => 53, "min" => 49, "max" => 57, "iqr" => 3.2 }, "force_left" => { "avg" => 415, "min" => 398, "max" => 430, "strokes" => [410, 418, 412, 422, 414, 416] }, "force_right" => { "avg" => 408, "min" => 390, "max" => 424, "strokes" => [405, 412, 404, 415, 406, 408] } },
            { "id" => "SES-009", "athlete" => "Jaime Pastor", "date" => "2026-11-05", "style" => "Crol / Libre", "distance" => "50 m", "distance_m" => 50, "time_sec" => 24.95, "split_50m" => 24.95, "reaction_time" => 0.58, "turn_time" => 1.09, "stroke_rate" => 58.4, "speed_ms" => 2.00, "elbow_angle" => { "avg" => 91, "min" => 88, "max" => 94, "iqr" => 2.6, "phase_entry" => 29, "phase_pull" => 91, "phase_push" => 156 }, "shoulder_angle" => { "avg" => 58, "min" => 55, "max" => 61, "iqr" => 2.5 }, "force_left" => { "avg" => 450, "min" => 435, "max" => 465, "strokes" => [448, 452, 445, 458, 449, 451] }, "force_right" => { "avg" => 455, "min" => 440, "max" => 470, "strokes" => [452, 458, 450, 462, 454, 456] } }
          ]
        }
      end
    end
  end
end
