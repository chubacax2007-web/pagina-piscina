require "net/http"
require "uri"
require "json"

class EmailService
  BREVO_URL = URI("https://api.brevo.com/v3/smtp/email")

  def self.send_recovery_code(to_email:, user_name:, code:)
    api_key = ENV["BREVO_API_KEY"]
    sender_email = ENV["BREVO_SENDER_EMAIL"]
    raise "Faltan BREVO_API_KEY o BREVO_SENDER_EMAIL en Render." if api_key.to_s.strip.empty? || sender_email.to_s.strip.empty?

    payload = {
      sender: { name: "SWiiTroom Seguridad", email: sender_email },
      to: [{ email: to_email, name: user_name }],
      subject: "SWiiTroom - Código de verificación para recuperar tu cuenta",
      htmlContent: <<~HTML
        <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px;">
          <h2 style="color: #0284c7; margin-top: 0;">SWiiTroom — Recuperación de Cuenta</h2>
          <p>Hola <strong>#{user_name}</strong>,</p>
          <p>Recibimos una solicitud para restablecer tu contraseña. Ingresa este código en la plataforma:</p>
          <div style="background: #f0f9ff; border: 2px dashed #0284c7; border-radius: 12px; padding: 16px; text-align: center; margin: 20px 0;">
            <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #0369a1;">#{code}</span>
          </div>
          <p style="font-size: 13px; color: #475569;">Este código expira en <strong>15 minutos</strong>. Si no solicitaste este cambio, ignora este mensaje.</p>
        </div>
      HTML
    }

    http = Net::HTTP.new(BREVO_URL.host, BREVO_URL.port)
    http.use_ssl = true
    http.open_timeout = 5
    http.read_timeout = 8

    request = Net::HTTP::Post.new(BREVO_URL)
    request["api-key"] = api_key
    request["Content-Type"] = "application/json"
    request["Accept"] = "application/json"
    request.body = payload.to_json

    response = http.request(request)
    unless response.is_a?(Net::HTTPSuccess)
      Rails.logger.error("[EmailService] Error Brevo HTTP #{response.code}: #{response.body}")
      raise "No se pudo enviar el correo de verificación (HTTP #{response.code})."
    end

    true
  end
end
